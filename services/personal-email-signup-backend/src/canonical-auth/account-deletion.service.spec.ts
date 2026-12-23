import { createHash } from "node:crypto";
import { ServiceUnavailableException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  AuthSafetyPrismaService,
  PrismaService,
} from "../../prisma/prisma.module";
import { ConfigService } from "../config/config.service";
import { SafetyOrderingService } from "../safety-ordering/safety-ordering.service";
import { AuthAccountDeletionFenceClient } from "./account-deletion-fence.client";
import {
  AccountDeletionFenceClient,
  AccountDeletionService,
  DeletionFenceReceipt,
} from "./account-deletion.service";

describe("AccountDeletionService", () => {
  const subject = "00000000-0000-4000-8000-000000000001";
  const operationId = "00000000-0000-4000-8000-000000000002";
  const receiptFor = (
    requestedSubject: string,
    requestedOperationId: string,
    requestHash: string,
    lifecycleRevision: string,
  ): DeletionFenceReceipt => ({
    operationId: requestedOperationId,
    subject: requestedSubject,
    requestHash,
    lifecycleRevision,
    state: "FENCED",
    receiptHash: "e".repeat(64),
  });

  function createDependencies() {
    const lockTx = {
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: subject, accountStatusVersion: 0 }),
      },

      $queryRaw: jest.fn().mockResolvedValue([{ acquired: true }]),
    };
    const prisma = {
      $transaction: jest.fn(
        (callback: (tx: typeof lockTx) => Promise<unknown>) => callback(lockTx),
      ),
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      safetyOperation: { findUnique: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest
        .fn<Promise<unknown>, [TemplateStringsArray, ...unknown[]]>()
        .mockResolvedValue([]),
    };
    const mutationTx = {
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      safetyOperation: { update: jest.fn() },
      refreshToken: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      outboxEvent: { create: jest.fn() },
      user: {
        findUnique: jest.fn().mockResolvedValue({ accountStatusVersion: 0 }),
        delete: jest.fn(),
      },
    };
    const coordinator = new SafetyOrderingService(
      prisma as unknown as AuthSafetyPrismaService,
    );
    const safety = {
      rotatePendingDeletions: (limit: number) =>
        coordinator.rotatePendingDeletions(limit),
      beginAccountDeletion: jest.fn().mockResolvedValue({ state: "HELD" }),
      runAccountMutation: jest.fn(
        ({ commit }: { commit: (tx: typeof mutationTx) => Promise<unknown> }) =>
          commit(mutationTx),
      ),
    };
    type FenceRequest = Parameters<
      AccountDeletionFenceClient["prepareProfile"]
    >;
    const fences = {
      prepareProfile: jest.fn((...args: FenceRequest) =>
        Promise.resolve(receiptFor(...args)),
      ),
      prepareChat: jest.fn((...args: FenceRequest) =>
        Promise.resolve(receiptFor(...args)),
      ),
      prepareRealtime: jest.fn((...args: FenceRequest) =>
        Promise.resolve(receiptFor(...args)),
      ),
    } satisfies jest.Mocked<AccountDeletionFenceClient>;
    const config = { get: jest.fn(() => true) };
    return { prisma, safety, fences, config };
  }

  let deps: ReturnType<typeof createDependencies>;
  let service: AccountDeletionService;

  beforeEach(async () => {
    deps = createDependencies();
    const module = await Test.createTestingModule({
      providers: [
        AccountDeletionService,
        { provide: PrismaService, useValue: deps.prisma },
        { provide: SafetyOrderingService, useValue: deps.safety },
        { provide: AuthAccountDeletionFenceClient, useValue: deps.fences },
        { provide: ConfigService, useValue: deps.config },
      ],
    }).compile();
    service = module.get(AccountDeletionService);
  });

  it("does not irreversibly accept deletion until every required subject fence is durable", async () => {
    let releaseRealtime!: () => void;
    deps.fences.prepareRealtime.mockImplementation(
      (
        requestedSubject: string,
        requestedOperationId: string,
        requestHash: string,
        lifecycleRevision: string,
      ) =>
        new Promise<DeletionFenceReceipt>((resolve) => {
          releaseRealtime = () =>
            resolve(
              receiptFor(
                requestedSubject,
                requestedOperationId,
                requestHash,
                lifecycleRevision,
              ),
            );
        }),
    );

    const pending = service.requestDeletion(subject, operationId);
    await new Promise((resolve) => setImmediate(resolve));

    expect(deps.safety.runAccountMutation).not.toHaveBeenCalled();
    expect(deps.fences.prepareProfile).toHaveBeenCalledWith(
      subject,
      operationId,
      expect.any(String),
      "1",
    );
    expect(deps.fences.prepareChat).toHaveBeenCalledWith(
      subject,
      operationId,
      expect.any(String),
      "1",
    );
    releaseRealtime();

    await expect(pending).resolves.toMatchObject({
      state: "CLEANUP_IN_PROGRESS",
    });
    expect(deps.safety.runAccountMutation).toHaveBeenCalledTimes(1);
  });

  it("recovers only persisted PREPARING operations using the original subject and operation identity", async () => {
    deps.prisma.$queryRaw.mockResolvedValueOnce([{ operationId, subject }]);
    const result = await service.recoverPendingDeletions(25);
    expect(result).toBe(1);
    const [sql, limit] = deps.prisma.$queryRaw.mock.calls[0];
    expect(limit).toBe(25);
    expect(sql.join(" ")).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql.join(" ")).toContain("SET updated_at = statement_timestamp()");
    expect(deps.safety.beginAccountDeletion).toHaveBeenCalledWith({
      operationId,
      subjectId: subject,
      commandHash: createHash("sha256")
        .update(
          JSON.stringify(["auth-account-deletion-v1", subject, operationId]),
        )
        .digest("hex"),
    });
    expect(deps.fences.prepareProfile).toHaveBeenCalledTimes(1);
    expect(deps.fences.prepareChat).toHaveBeenCalledTimes(1);
    expect(deps.fences.prepareRealtime).toHaveBeenCalledTimes(1);
    expect(deps.safety.runAccountMutation).toHaveBeenCalledTimes(1);
    expect(deps.prisma.$queryRaw.mock.calls[0][0].join(" ")).toContain(
      "request_metadata->>'phase' = 'PREPARING'",
    );
  });

  it("continues a recovery batch after one operation fails closed", async () => {
    const secondSubject = "00000000-0000-4000-8000-000000000003";
    const secondOperation = "00000000-0000-4000-8000-000000000004";
    deps.prisma.$queryRaw.mockResolvedValueOnce([
      { operationId, subject },
      { operationId: secondOperation, subject: secondSubject },
    ]);
    deps.fences.prepareRealtime
      .mockRejectedValueOnce(new Error("receipt unavailable"))
      .mockImplementationOnce((...args) =>
        Promise.resolve({
          ...receiptFor(...args),
          receiptHash: "f".repeat(64),
        }),
      );
    await expect(service.recoverPendingDeletions()).resolves.toBe(2);
    expect(deps.fences.prepareRealtime).toHaveBeenCalledTimes(2);
    expect(deps.safety.runAccountMutation).toHaveBeenCalledTimes(1);
  });

  it("returns pending without duplicating downstream fence calls when another recovery owns the subject lock", async () => {
    deps.prisma.$transaction.mockImplementationOnce((callback) =>
      callback({
        user: { findUnique: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([{ acquired: false }]),
      }),
    );

    await expect(
      service.requestDeletion(subject, operationId),
    ).resolves.toEqual({
      operationId,
      state: "PENDING",
    });
    expect(deps.fences.prepareProfile).not.toHaveBeenCalled();
    expect(deps.fences.prepareChat).not.toHaveBeenCalled();
    expect(deps.fences.prepareRealtime).not.toHaveBeenCalled();
    expect(deps.safety.runAccountMutation).not.toHaveBeenCalled();
  });

  it("leaves the deletion operation pending when a required fence is unavailable", async () => {
    deps.fences.prepareChat.mockRejectedValue(
      new ServiceUnavailableException(),
    );

    await expect(
      service.requestDeletion(subject, operationId),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(deps.safety.runAccountMutation).not.toHaveBeenCalled();
  });

  it("rejects deletion when the production activation gate is disabled", async () => {
    deps.config.get.mockReturnValue(false);

    await expect(
      service.requestDeletion(subject, operationId),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(deps.safety.beginAccountDeletion).not.toHaveBeenCalled();
  });

  it("does not treat a tombstone as success for a different idempotency key", async () => {
    deps.prisma.accountDeletionTombstone.findUnique.mockResolvedValue({
      lifecycleRevision: 2n,
    });

    await expect(
      service.requestDeletion(subject, "00000000-0000-4000-8000-000000000003"),
    ).rejects.toThrow(
      "Account deletion was already accepted under a different operation",
    );
  });

  it("returns only the durable deletion status for an exact retry after the Auth User is gone", async () => {
    const commandHash = createHash("sha256")
      .update(
        JSON.stringify(["auth-account-deletion-v1", subject, operationId]),
      )
      .digest("hex");
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          callerId: "auth-account-lifecycle",
          type: "ACCOUNT_MUTATION",
          subjects: [subject],
          resourceKeys: [`account:${subject}`],
          commandHash,
        }),
      )
      .digest("hex");
    deps.prisma.accountDeletionTombstone.findUnique.mockResolvedValue({
      lifecycleRevision: 17n,
    });
    const operation = {
      requestHash,
      operationType: "ACCOUNT_MUTATION",
      callerServiceId: "auth-account-lifecycle",
      subjects: [subject],
      resourceKeys: [`account:${subject}`],
      requestMetadata: {
        purpose: "ACCOUNT_DELETION_V1",
        phase: "CLEANUP_IN_PROGRESS",
        lifecycleRevision: "17",
      },
      state: "FINALIZED",
    };
    deps.prisma.safetyOperation.findUnique.mockResolvedValue(operation);
    await expect(
      service.getAcceptedRetry(subject, operationId),
    ).resolves.toEqual({
      operationId,
      state: "CLEANUP_IN_PROGRESS",
      lifecycleRevision: "17",
    });

    deps.prisma.safetyOperation.findUnique.mockResolvedValue({
      ...operation,
      requestMetadata: {
        ...operation.requestMetadata,
        phase: ["CLEANUP_IN_PROGRESS"],
      },
    });
    await expect(
      service.getAcceptedRetry(subject, operationId),
    ).resolves.toBeNull();
  });

  it("allows only an exact hash-bound retry while deletion is pending behind another account resource", async () => {
    const commandHash = createHash("sha256")
      .update(
        JSON.stringify(["auth-account-deletion-v1", subject, operationId]),
      )
      .digest("hex");
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          callerId: "auth-account-lifecycle",
          type: "ACCOUNT_MUTATION",
          subjects: [subject],
          resourceKeys: [`account:${subject}`],
          commandHash,
        }),
      )
      .digest("hex");
    deps.prisma.accountDeletionTombstone.findUnique.mockResolvedValue(null);
    deps.prisma.safetyOperation.findUnique.mockResolvedValue({
      requestHash,
      operationType: "ACCOUNT_MUTATION",
      callerServiceId: "auth-account-lifecycle",
      subjects: [subject],
      resourceKeys: [`account:${subject}`],
      requestMetadata: { purpose: "ACCOUNT_DELETION_V1", phase: "PREPARING" },
      state: "HELD",
    });

    await expect(
      service.getAcceptedRetry(subject, operationId),
    ).resolves.toEqual({
      operationId,
      state: "PENDING",
    });
  });
});
