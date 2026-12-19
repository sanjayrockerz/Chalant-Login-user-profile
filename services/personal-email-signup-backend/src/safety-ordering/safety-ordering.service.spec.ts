import { ConflictException, ForbiddenException } from "@nestjs/common";
import { SafetyOperation } from "@prisma/client";
import { ConfigService } from "../config/config.service";
import { ChatMatchJournalClient } from "./chat-match-journal.client";
import { SafetyCaller, SafetyOrderingService } from "./safety-ordering.service";
import { AuthSafetyPrismaService } from "../../prisma/prisma.module";

describe("SafetyOrderingService Chat verification", () => {
  const operationId = "00000000-0000-4000-8000-000000000001";
  const a = "00000000-0000-4000-8000-000000000002";
  const b = "00000000-0000-4000-8000-000000000003";
  const pairKey = `pair:${a}:${b}`;
  const operation: SafetyOperation = {
    id: operationId,
    requestHash: "a".repeat(64),
    requestMetadata: null,
    recoveryMetadata: null,
    operationType: "BLOCK",
    callerServiceId: "profile-connections-service",
    state: "HELD",
    resourceKeys: [pairKey],
    subjects: [a, b],
    fenceEpochs: { [pairKey]: "9" },
    waiterTickets: {},
    createdAt: new Date("2026-11-21T00:00:00.000Z"),
    updatedAt: new Date("2026-11-21T00:00:01.000Z"),
    failureCode: null,
    sourceRevisions: null,
    sourceReceipt: null,
    chatReceipt: null,
  };

  function serviceFor(row: SafetyOperation | null) {
    return new SafetyOrderingService({
      safetyOperation: { findUnique: jest.fn().mockResolvedValue(row) },
      safetyOperationWaiter: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as AuthSafetyPrismaService);
  }

  const chat: SafetyCaller = {
    id: "chat-backend-service",
    audience: "auth-safety-ordering",
    scope: "safety:operations:chat:inspect",
  };

  it("requires the authenticated versioned abort scope before loading Chat evidence", async () => {
    const previous = process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED;
    process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED = "true";
    const verifyOperation = jest.fn();
    const transaction = jest.fn();
    const instance = new SafetyOrderingService(
      { $transaction: transaction } as unknown as AuthSafetyPrismaService,
      undefined,
      { verifyOperation } as never,
    );
    try {
      await expect(
        instance.abortMatchWithReceiptV1(
          { ...chat, scope: "safety:operations:inspect" },
          operationId,
          "a".repeat(64),
        ),
      ).rejects.toThrow(/abort scope/i);
      expect(verifyOperation).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined)
        delete process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED;
      else process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED = previous;
    }
  });

  it("rejects a committed Chat journal before opening an Auth transaction", async () => {
    const previous = process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED;
    process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED = "true";
    const transaction = jest.fn();
    const instance = new SafetyOrderingService(
      { $transaction: transaction } as unknown as AuthSafetyPrismaService,
      undefined,
      {
        verifyAbortReceiptV1: jest
          .fn()
          .mockRejectedValue(
            new ConflictException(
              "Chat does not contain an immutable ABORTED receipt",
            ),
          ),
      } as never,
    );
    try {
      await expect(
        instance.abortMatchWithReceiptV1(
          { ...chat, scope: "safety:operations:abort" },
          operationId,
          "a".repeat(64),
        ),
      ).rejects.toThrow(/aborted/i);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined)
        delete process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED;
      else process.env.AUTH_MATCH_ABORT_RECEIPT_V1_ENABLED = previous;
    }
  });

  it("enables DISCLOSURE only with its explicit flag, independent of NODE_ENV", () => {
    const previous = {
      nodeEnv: process.env.NODE_ENV,
      enabled: process.env.AUTH_DISCLOSURE_ENABLED,
    };
    const instance = serviceFor(operation);
    try {
      process.env.NODE_ENV = "production";
      delete process.env.AUTH_DISCLOSURE_ENABLED;
      expect(instance["disclosureEnabled"]()).toBe(false);
      process.env.AUTH_DISCLOSURE_ENABLED = "true";
      expect(instance["disclosureEnabled"]()).toBe(true);
      process.env.AUTH_DISCLOSURE_ENABLED = "enabled";
      expect(() => instance["disclosureEnabled"]()).toThrow(
        "AUTH_DISCLOSURE_ENABLED must be true or false",
      );
    } finally {
      if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous.nodeEnv;
      if (previous.enabled === undefined)
        delete process.env.AUTH_DISCLOSURE_ENABLED;
      else process.env.AUTH_DISCLOSURE_ENABLED = previous.enabled;
    }
  });

  it("replays a finalized void account mutation from its explicit null receipt", async () => {
    const caller: SafetyCaller = {
      id: "auth-account-lifecycle",
      audience: "auth-safety-ordering",
      scope: "safety:operations:request",
    };
    const instance = serviceFor({
      ...operation,
      callerServiceId: caller.id,
      operationType: "ACCOUNT_MUTATION",
      state: "FINALIZED",
      sourceReceipt: { result: null },
    });
    jest
      .spyOn(instance, "createOrGet")
      .mockResolvedValue(await instance.getOperation(operationId, caller));

    await expect(
      instance.runAccountMutation({
        operationId,
        subjectId: a,
        commandHash: "a".repeat(64),
        commit: jest.fn(),
      }),
    ).resolves.toBeNull();
  });

  it("allows Chat to inspect exact pair subjects and the held resource epoch", async () => {
    const result = await serviceFor(operation).getOperationForChat(
      operationId,
      chat,
    );

    expect(result).toMatchObject({
      operationId,
      type: "BLOCK",
      state: "HELD",
      callerServiceId: "profile-connections-service",
      resourceKeys: [pairKey],
      subjects: [a, b],
      fenceEpochs: { [pairKey]: "9" },
      permitIssued: false,
    });
  });

  it("does not let Chat inspect account operations through the pair verification scope", async () => {
    await expect(
      serviceFor({
        ...operation,
        operationType: "ACCOUNT_MUTATION",
      }).getOperationForChat(operationId, chat),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("does not let another Auth client use the Chat pair-inspection scope", async () => {
    await expect(
      serviceFor(operation).getOperationForChat(operationId, {
        ...chat,
        id: "untrusted-client",
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("keeps the operation owner inspection behavior unchanged", async () => {
    const profile: SafetyCaller = {
      id: "profile-connections-service",
      audience: "auth-safety-ordering",
      scope: "safety:operations:inspect",
    };

    const result = await serviceFor(operation).getOperation(
      operationId,
      profile,
    );
    expect(result).toMatchObject({ operationId, subjects: [a, b] });
  });

  it("derives a MATCH permit only from a checked, source-verified test operation", async () => {
    const previous = {
      nodeEnv: process.env.NODE_ENV,
      enabled: process.env.AUTH_MATCH_COMMITMENT_ENABLED,
      testMode: process.env.AUTH_MATCH_COMMITMENT_TEST_MODE,
      sourceEnabled: process.env.AUTH_MATCH_SOURCE_CHECK_ENABLED,
      sourceTestMode: process.env.AUTH_MATCH_SOURCE_CHECK_TEST_MODE,
    };
    process.env.NODE_ENV = "test";
    process.env.AUTH_MATCH_COMMITMENT_ENABLED = "true";
    process.env.AUTH_MATCH_COMMITMENT_TEST_MODE = "true";
    try {
      const match = {
        ...operation,
        operationType: "MATCH",
        state: "CHECKED",
        callerServiceId: "chat-backend-service",
        resourceKeys: [`account:${a}`, `account:${b}`, pairKey].sort(),
        fenceEpochs: {
          [`account:${a}`]: "2",
          [`account:${b}`]: "3",
          [pairKey]: "4",
        },
        requestMetadata: {
          proposalId: "00000000-0000-4000-8000-000000000004",
          chatOperationId: "00000000-0000-4000-8000-000000000005",
          participants: [
            {
              authSubject: a,
              searchId: "00000000-0000-4000-8000-000000000006",
              generation: "1",
              originatingSessionId: "00000000-0000-4000-8000-000000000007",
            },
            {
              authSubject: b,
              searchId: "00000000-0000-4000-8000-000000000008",
              generation: "2",
              originatingSessionId: "00000000-0000-4000-8000-000000000009",
            },
          ],
        },
        sourceRevisions: {
          eligibility: {
            sourceCheckOnly: false,
            permitPolicy: "C17_DISPOSABLE_MATCH_V1",
          },
          profile: { pairRevision: 9 },
          accounts: { [a]: { revision: 3 }, [b]: { revision: 4 } },
        },
      } satisfies SafetyOperation;
      const inspect = (row: SafetyOperation) =>
        serviceFor(row).getMatchOperationForChat(operationId, {
          ...chat,
          scope: "safety:operations:chat:match:inspect",
        });
      const { matchPermit: permit } = await inspect(match);
      expect(permit).toMatchObject({
        operationId,
        proposalId: match.requestMetadata.proposalId,
        chatOperationId: match.requestMetadata.chatOperationId,
        testOnly: true,
      });
      expect(permit.permitId).toMatch(/^[a-f0-9]{64}$/);
      expect(
        (await inspect({ ...match, state: "HELD" })).matchPermit,
      ).toBeNull();
      process.env.NODE_ENV = "development";
      expect((await inspect(match)).matchPermit).toBeNull();
      process.env.NODE_ENV = "production";
      process.env.AUTH_MATCH_SOURCE_CHECK_ENABLED = "true";
      process.env.AUTH_MATCH_SOURCE_CHECK_TEST_MODE = "false";
      process.env.AUTH_MATCH_COMMITMENT_TEST_MODE = "false";
      process.env.AUTH_MATCH_COMMITMENT_ENABLED = "true";
      const productionMatch = {
        ...match,
        sourceRevisions: {
          ...match.sourceRevisions,
          eligibility: { sourceCheckOnly: false, permitPolicy: "MATCH_V1" },
        },
      };
      const { matchPermit: productionPermit } = await inspect(productionMatch);
      expect(productionPermit).toMatchObject({
        policy: "MATCH_V1",
        operationId,
        proposalId: match.requestMetadata.proposalId,
      });
      expect(productionPermit).not.toHaveProperty("testOnly");
      expect(productionPermit.permitId).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous.nodeEnv;
      if (previous.enabled === undefined)
        delete process.env.AUTH_MATCH_COMMITMENT_ENABLED;
      else process.env.AUTH_MATCH_COMMITMENT_ENABLED = previous.enabled;
      if (previous.testMode === undefined)
        delete process.env.AUTH_MATCH_COMMITMENT_TEST_MODE;
      else process.env.AUTH_MATCH_COMMITMENT_TEST_MODE = previous.testMode;
      if (previous.sourceEnabled === undefined)
        delete process.env.AUTH_MATCH_SOURCE_CHECK_ENABLED;
      else process.env.AUTH_MATCH_SOURCE_CHECK_ENABLED = previous.sourceEnabled;
      if (previous.sourceTestMode === undefined)
        delete process.env.AUTH_MATCH_SOURCE_CHECK_TEST_MODE;
      else
        process.env.AUTH_MATCH_SOURCE_CHECK_TEST_MODE = previous.sourceTestMode;
    }
  });

  it("accepts each fresh disclosure only from current PostgreSQL consent evidence, including a prior reveal", () => {
    const instance = serviceFor(null);
    const binding = {
      operationId,
      roomId: "00000000-0000-4000-8000-000000000004",
      requesterSubject: a,
      participantSubjects: [a, b],
    };
    const state = {
      operationId,
      roomId: binding.roomId,
      requesterSubject: a,
      participantSubjects: [a, b],
      source: "POSTGRESQL",
      state: "ELIGIBLE",
      revealOutcome: "READY",
      consentLockedAt: "2026-11-23T10:30:00.000Z",
      decisionA: true,
      decisionB: true,
      safetyRestricted: false,
      noMessageTermination: false,
      roomStatus: "ACTIVE",
      endReason: null,
      matchAt: "2026-11-23T10:00:00.000Z",
      firstMessageAt: "2026-11-23T10:01:00.000Z",
      eligibleAt: "2026-11-23T10:31:00.000Z",
      databaseNow: "2026-11-23T10:32:00.000Z",
    };
    expect(instance["validChatDisclosureState"](state, binding)).toBe(true);
    expect(
      instance["validChatDisclosureState"](
        {
          ...state,
          revealOutcome: "DISPATCHED",
          roomStatus: "REVEALED",
          endReason: "MUTUAL_REVEAL",
        },
        binding,
      ),
    ).toBe(true);
    expect(
      instance["validChatDisclosureState"](
        { ...state, source: "REDIS" },
        binding,
      ),
    ).toBe(false);
    expect(
      instance["validChatDisclosureState"](
        { ...state, safetyRestricted: true },
        binding,
      ),
    ).toBe(false);
    expect(
      instance["validChatDisclosureState"](
        { ...state, databaseNow: "2026-11-23T10:30:59.999Z" },
        binding,
      ),
    ).toBe(false);
  });

  function disclosureServiceFor(
    row: SafetyOperation & { fenceEpochs: Record<string, string> },
    evidence: Record<string, unknown>,
  ) {
    let stored: SafetyOperation = row;
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce(
          row.resourceKeys.map((resourceKey) => ({
            resource_key: resourceKey,
            owner_operation_id: row.id,
            fence_epoch: BigInt(row.fenceEpochs[resourceKey]),
          })),
        )
        .mockResolvedValueOnce([row]),
      safetyOperation: {
        update: jest.fn(({ data }: { data: Partial<SafetyOperation> }) => {
          stored = { ...stored, ...data };
          return Promise.resolve(stored);
        }),
      },
      safetyResource: {
        updateMany: jest
          .fn()
          .mockResolvedValue({ count: row.resourceKeys.length }),
      },
    };
    const prisma = {
      safetyOperation: { findUnique: jest.fn(() => Promise.resolve(stored)) },
      safetyOperationWaiter: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    };
    const chatJournal = new ChatMatchJournalClient(new ConfigService());
    jest.spyOn(chatJournal, "verifyDisclosure").mockResolvedValue(evidence);
    const service = new SafetyOrderingService(
      prisma as unknown as AuthSafetyPrismaService,
      undefined,
      chatJournal,
    );
    return { service, release: tx.safetyResource.updateMany };
  }

  it("does not release DISCLOSURE resources from the room-commit receipt alone", async () => {
    const prior = process.env.AUTH_DISCLOSURE_ENABLED;
    process.env.AUTH_DISCLOSURE_ENABLED = "true";
    const requestHash = "a".repeat(64);
    const resources = ["account:a", "account:b", "pair:a:b"];
    const fenceEpochs = { "account:a": "1", "account:b": "2", "pair:a:b": "3" };
    const sourceRevisions = {
      account: { revision: 7 },
      profile: { revision: 8 },
    };
    const disclosure = {
      ...operation,
      operationType: "DISCLOSURE",
      callerServiceId: "chat-backend-service",
      state: "CHECKED",
      requestHash,
      requestMetadata: {
        roomId: "00000000-0000-4000-8000-000000000004",
        requesterSubject: a,
        participantSubjects: [a, b],
      },
      resourceKeys: resources,
      fenceEpochs,
      sourceRevisions,
    } satisfies SafetyOperation;
    const chatReceipt = {
      kind: "CHAT_DISCLOSURE_COMMITTED",
      operationId,
      payloadHash: requestHash,
      resourceKeys: resources,
      fenceEpochs,
      sourceRevisions,
      transactionId: "123",
    };
    const { service, release } = disclosureServiceFor(disclosure, {
      operationId,
      state: "COMMITTED",
      roomId: disclosure.requestMetadata.roomId,
      requesterSubject: a,
      receipt: chatReceipt,
    });
    try {
      await expect(
        service.finalizeDisclosure(
          {
            ...chat,
            scope: "safety:operations:disclosure:finalize",
          },
          operationId,
          chatReceipt,
        ),
      ).rejects.toThrow("handoff");
      expect(release).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.AUTH_DISCLOSURE_ENABLED;
      else process.env.AUTH_DISCLOSURE_ENABLED = prior;
    }
  });

  it("accepts an exact terminal handoff receipt for DISCLOSURE resource release", async () => {
    const prior = process.env.AUTH_DISCLOSURE_ENABLED;
    process.env.AUTH_DISCLOSURE_ENABLED = "true";
    const requestHash = "a".repeat(64);
    const resources = ["account:a", "account:b", "pair:a:b"];
    const fenceEpochs = { "account:a": "1", "account:b": "2", "pair:a:b": "3" };
    const sourceRevisions = {
      account: { revision: 7 },
      profile: { revision: 8 },
    };
    const roomId = "00000000-0000-4000-8000-000000000004";
    const disclosure = {
      ...operation,
      operationType: "DISCLOSURE",
      callerServiceId: "chat-backend-service",
      state: "CHECKED",
      requestHash,
      requestMetadata: {
        roomId,
        requesterSubject: a,
        participantSubjects: [a, b],
      },
      resourceKeys: resources,
      fenceEpochs,
      sourceRevisions,
    } satisfies SafetyOperation;
    const roomCommitReceipt = {
      kind: "CHAT_DISCLOSURE_COMMITTED",
      operationId,
      payloadHash: requestHash,
      resourceKeys: resources,
      fenceEpochs,
      sourceRevisions,
      transactionId: "123",
    };
    const canonical = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      if (value && typeof value === "object") {
        return `{${Object.keys(value)
          .sort()
          .map(
            (key) =>
              `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
          )
          .join(",")}}`;
      }
      return JSON.stringify(value);
    };
    const { createHash } = await import("crypto");
    const terminalReceipt = {
      receiptId: `${operationId}:handoff`,
      kind: "CHAT_DISCLOSURE_HANDOFF_COMPLETED",
      operationId,
      roomId,
      requesterSubject: a,
      counterpartSubject: b,
      requestHash,
      chatRequestHash: requestHash,
      roomCommitReceiptHash: createHash("sha256")
        .update(canonical(roomCommitReceipt))
        .digest("hex"),
      resourceKeys: resources,
      fenceEpochs,
      sourceRevisions,
      dispatchOwnerId: "00000000-0000-4000-8000-000000000005",
      payloadHash: "c".repeat(64),
      byteLength: 42,
      transactionId: "124",
      occurredAt: "2026-11-29T12:00:00.000Z",
    };
    const { service, release } = disclosureServiceFor(disclosure, {
      operationId,
      state: "HANDOFF_COMPLETED",
      roomId,
      requesterSubject: a,
      counterpartSubject: b,
      requestHash,
      resourceKeys: resources,
      fenceEpochs,
      sourceRevisions,
      receipt: terminalReceipt,
      roomCommitReceipt,
    });
    try {
      await expect(
        service.finalizeDisclosure(
          {
            ...chat,
            scope: "safety:operations:disclosure:finalize",
          },
          operationId,
          { ...terminalReceipt, payloadHash: "d".repeat(64) },
        ),
      ).rejects.toThrow("handoff");
      expect(release).not.toHaveBeenCalled();
      await expect(
        service.finalizeDisclosure(
          {
            ...chat,
            scope: "safety:operations:disclosure:finalize",
          },
          operationId,
          terminalReceipt,
        ),
      ).resolves.toMatchObject({ state: "FINALIZED" });
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith({
        where: {
          resourceKey: { in: resources },
          ownerOperationId: operationId,
        },
        data: { ownerOperationId: null },
      });
    } finally {
      if (prior === undefined) delete process.env.AUTH_DISCLOSURE_ENABLED;
      else process.env.AUTH_DISCLOSURE_ENABLED = prior;
    }
  });

  function noDispatchFixture() {
    const resources = ["account:a", "account:b", "pair:a:b"];
    const roomId = "00000000-0000-4000-8000-000000000004";
    const operation = {
      id: operationId,
      operationType: "DISCLOSURE",
      callerServiceId: "chat-backend-service",
      state: "CHECKED",
      requestHash: "a".repeat(64),
      requestMetadata: {
        roomId,
        requesterSubject: a,
        participantSubjects: [a, b],
      },
      resourceKeys: resources,
      fenceEpochs: { "account:a": "1", "account:b": "2", "pair:a:b": "3" },
      sourceRevisions: { source: "7" },
    };
    const receipt = {
      receiptId: `${operationId}:no-dispatch`,
      operationId,
      resourceKeys: resources,
      kind: "NO_PROTECTED_EFFECT",
      transactionId: "9",
      payloadHash: operation.requestHash,
      committedAt: "2026-11-29T12:00:00.000Z",
      occurredAt: "2026-11-29T12:00:00.000Z",
      noIdentityHandoff: true,
      roomCommitReceiptHash: "b".repeat(64),
      fenceEpochs: operation.fenceEpochs,
      sourceRevisions: operation.sourceRevisions,
    };
    return { resources, roomId, operation, receipt };
  }

  it("releases only exact checked DISCLOSURE owners with verified no-dispatch evidence", async () => {
    const { resources, roomId, operation, receipt } = noDispatchFixture();
    const release = jest.fn().mockResolvedValue({ count: resources.length });
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([operation]),
      safetyResource: { updateMany: release },
      safetyOperationWaiter: { deleteMany: jest.fn() },
      safetyOperation: { update: jest.fn() },
    };
    const instance = new SafetyOrderingService(
      {
        safetyOperation: { findUnique: jest.fn().mockResolvedValue(operation) },
        safetyOperationWaiter: { findFirst: jest.fn().mockResolvedValue(null) },
        $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
      } as unknown as AuthSafetyPrismaService,
      undefined,
      {
        verifyDisclosure: jest.fn().mockResolvedValue({
          operationId,
          roomId,
          requesterSubject: a,
          state: "ABORTED_NO_DISPATCH",
          receipt,
        }),
      } as never,
    );
    await instance.abort(
      { ...chat, scope: "safety:operations:abort" },
      receipt,
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith({
      where: { resourceKey: { in: resources }, ownerOperationId: operationId },
      data: { ownerOperationId: null },
    });
    expect(tx.safetyOperation.update).toHaveBeenLastCalledWith({
      where: { id: operationId },
      data: { state: "FINALIZED" },
    });
  });

  it("does not release DISCLOSURE resources from a caller-supplied no-effect receipt", async () => {
    const { roomId, operation, receipt } = noDispatchFixture();
    const tx = jest.fn();
    const instance = new SafetyOrderingService(
      {
        safetyOperation: { findUnique: jest.fn().mockResolvedValue(operation) },
        $transaction: tx,
      } as unknown as AuthSafetyPrismaService,
      undefined,
      {
        verifyDisclosure: jest.fn().mockResolvedValue({
          operationId,
          state: "COMMITTED",
          roomId,
          requesterSubject: a,
          receipt,
        }),
      } as never,
    );
    await expect(
      instance.abort(
        {
          id: "chat-backend-service",
          audience: "auth-safety-ordering",
          scope: "safety:operations:abort",
        },
        receipt as never,
      ),
    ).rejects.toThrow("no-dispatch");
    expect(tx).not.toHaveBeenCalled();
  });
});
