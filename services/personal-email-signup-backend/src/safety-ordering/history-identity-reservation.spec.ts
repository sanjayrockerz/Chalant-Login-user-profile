import { generateKeyPairSync } from "node:crypto";
import * as jwt from "jsonwebtoken";
import { AuthSafetyPrismaService } from "../../prisma/prisma.module";
import { ChatMatchJournalClient } from "./chat-match-journal.client";
import { HistoryIdentityReservationDto } from "./history-read.dto";
import { ProfilePairStateClient } from "./profile-pair-state.client";
import { SafetyOrderingService } from "./safety-ordering.service";

describe("ordered Auth historical identity", () => {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const scopes = {
    reserve: "safety:operations:history-identity:reserve",
    ordinary: "safety:operations:history:reserve",
    settle: "safety:operations:history:settle",
  };
  const caller = (scope: string) => ({
    id: "chat-backend-service",
    audience: "auth-safety-ordering",
    scope,
  });
  const previousEnv = process.env;
  const revision = "a".repeat(64);

  beforeEach(() => {
    process.env = {
      ...previousEnv,
      AUTH_HISTORY_READ_V1_ENABLED: "true",
      AUTH_HISTORY_IDENTITY_V1_ENABLED: "true",
      AUTH_HISTORY_DISPOSABLE_RUN: "20261219-0123456789",
      DATABASE_URL:
        "postgresql://127.0.0.1:5432/b2c8_20261219_0123456789_c6_auth",
      AUTH_DISCLOSURE_PERMIT_PRIVATE_KEY: keys.privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = previousEnv;
  });

  function fixture() {
    const iat = Math.floor(Date.now() / 1000);
    const input: HistoryIdentityReservationDto = {
      operationId: "00000000-0000-4000-8000-000000000001",
      requesterSubject: "00000000-0000-4000-8000-000000000002",
      sessionId: "00000000-0000-4000-8000-000000000003",
      scope: "identity",
      pageHash: "b".repeat(64),
      rooms: [
        {
          roomId: "00000000-0000-4000-8000-000000000004",
          counterpartSubject: "00000000-0000-4000-8000-000000000005",
          deadlineAt: new Date((iat + 20) * 1000).toISOString(),
        },
      ],
    };
    const counterpart = input.rooms[0].counterpartSubject;
    const verifyHistoryRead = jest.fn();
    const readHistoryVisibility = jest.fn().mockResolvedValue({
      userA: input.requesterSubject,
      userB: counterpart,
      visible: true,
      visibilityRevision: revision,
    });
    const readPairState = jest.fn().mockResolvedValue({
      userA: input.requesterSubject,
      userB: counterpart,
      aBlockedB: false,
      bBlockedA: false,
      pairRevision: "2",
      mappingIdentityHash: "c".repeat(64),
    });
    const tx = {
      user: {
        findMany: jest.fn().mockResolvedValue(
          [input.requesterSubject, counterpart].map((id) => ({
            id,
            accountStatus: "ACTIVE",
            accountStatusVersion: 1,
            isVerified: true,
          })),
        ),
      },
      identitySession: {
        findUnique: jest.fn().mockResolvedValue({
          userId: input.requesterSubject,
          revokedAt: null,
          expiresAt: new Date((iat + 15) * 1000),
        }),
      },
      safetyOperation: {
        findUniqueOrThrow: jest.fn(),
        update: jest.fn(),
      },
      safetyOperationWaiter: { deleteMany: jest.fn() },
    };
    const service = new SafetyOrderingService(
      {
        $transaction: (callback: (client: typeof tx) => unknown) =>
          callback(tx),
      } as unknown as AuthSafetyPrismaService,
      {
        readPairState,
        readHistoryVisibility,
      } as unknown as ProfilePairStateClient,
      { verifyHistoryRead } as unknown as ChatMatchJournalClient,
    );
    const internal = service as unknown as {
      historyReadContext(binding: HistoryIdentityReservationDto): {
        bindingHash: string;
        resourceKeys: string[];
      };
      createOperation(): Promise<unknown>;
      lockResources(): Promise<unknown>;
      lockOperation(): Promise<unknown>;
      releaseOwnedResources(): Promise<void>;
      advanceWaiters(): Promise<void>;
    };
    const { bindingHash, resourceKeys } = internal.historyReadContext(input);
    const fenceEpochs = Object.fromEntries(
      resourceKeys.map((key) => [key, "1"]),
    );
    const locked = {
      id: input.operationId,
      operationType: "HISTORY_READ",
      state: "HELD",
      callerServiceId: "chat-backend-service",
      fenceEpochs,
      requestMetadata: { policy: "HISTORY_IDENTITY_V1", bindingHash },
      resourceKeys,
      sourceRevisions: { visibilityRevision: revision, iat, exp: iat + 15 },
    };
    const create = jest
      .spyOn(internal, "createOperation")
      .mockResolvedValue(locked);
    jest.spyOn(internal, "lockOperation").mockResolvedValue(locked);
    jest.spyOn(internal, "lockResources").mockResolvedValue(
      resourceKeys.map((resource_key) => ({
        resource_key,
        owner_operation_id: input.operationId,
        fence_epoch: 1n,
      })),
    );
    const release = jest
      .spyOn(internal, "releaseOwnedResources")
      .mockResolvedValue(undefined);
    jest.spyOn(internal, "advanceWaiters").mockResolvedValue(undefined);
    verifyHistoryRead.mockResolvedValue({ state: "PENDING", bindingHash });
    tx.safetyOperation.findUniqueOrThrow.mockResolvedValue(locked);
    const receipt = {
      operationId: input.operationId,
      bindingHash,
      transactionId: "123",
    };
    return {
      input,
      service,
      tx,
      readPairState,
      readHistoryVisibility,
      verifyHistoryRead,
      create,
      release,
      receipt,
      locked,
      iat,
    };
  }

  it("binds a single room and the fresh Profile visibility revision to a separate audience", async () => {
    const { service, input, readHistoryVisibility, tx, locked, iat } =
      fixture();
    const { token } = await service.reserveHistoryIdentity(
      caller(scopes.reserve),
      input,
    );
    const grant = jwt.verify(token, keys.publicKey, {
      algorithms: ["RS256"],
      audience: "chat-history-identity",
      issuer: "chalant-auth-safety-ordering",
      subject: input.requesterSubject,
    });
    expect(grant).toMatchObject({
      ...input,
      policy: "HISTORY_IDENTITY_V1",
      visibilityRevision: revision,
      exp: iat + 15,
      fenceEpochs: locked.fenceEpochs,
    });
    expect(readHistoryVisibility).toHaveBeenCalledWith(
      input.requesterSubject,
      input.rooms[0].counterpartSubject,
    );
    expect(tx.safetyOperation.update.mock.calls).toMatchObject([
      [
        {
          data: {
            state: "CHECKED",
            sourceRevisions: { visibilityRevision: revision },
          },
        },
      ],
    ]);
  });

  it("requires the explicit identity feature, distinct scope and one room", async () => {
    const { service, input, verifyHistoryRead } = fixture();
    await expect(
      service.reserveHistoryIdentity(caller(scopes.ordinary), input),
    ).rejects.toThrow("Guarded history scope");
    await expect(
      service.reserveHistoryIdentity(caller(scopes.reserve), {
        ...input,
        rooms: [],
      }),
    ).rejects.toThrow("Invalid history resource binding");
    delete process.env.AUTH_HISTORY_IDENTITY_V1_ENABLED;
    await expect(
      service.reserveHistoryIdentity(caller(scopes.reserve), input),
    ).rejects.toThrow("Guarded history scope");
    expect(verifyHistoryRead).not.toHaveBeenCalled();
  });

  it.each(["aBlockedB", "bBlockedA"])(
    "denies identity when Profile reports %s",
    async (direction) => {
      const { service, input, tx, readPairState, readHistoryVisibility } =
        fixture();
      readPairState.mockResolvedValueOnce({ [direction]: true });
      await expect(
        service.reserveHistoryIdentity(caller(scopes.reserve), input),
      ).rejects.toThrow("History relationship access is unavailable");
      expect(readHistoryVisibility).not.toHaveBeenCalled();
      expect(tx.safetyOperation.update).not.toHaveBeenCalled();
    },
  );

  it("settles exact abort evidence after Profile denies visibility and the feature flag is off", async () => {
    const {
      service,
      input,
      release,
      receipt,
      verifyHistoryRead,
      readHistoryVisibility,
    } = fixture();
    readHistoryVisibility.mockResolvedValueOnce({
      visible: false,
      visibilityRevision: revision,
    });
    await expect(
      service.reserveHistoryIdentity(caller(scopes.reserve), input),
    ).rejects.toThrow("Historical identity visibility is unavailable");
    verifyHistoryRead.mockResolvedValueOnce({
      state: "ABORTED_NO_DISPATCH",
      bindingHash: receipt.bindingHash,
      binding: input,
      receipt: { ...receipt, kind: "NO_PROTECTED_EFFECT" },
    });
    delete process.env.AUTH_HISTORY_IDENTITY_V1_ENABLED;
    await expect(
      service.settleHistoryRead(caller(scopes.settle), input.operationId),
    ).resolves.toEqual({ operationId: input.operationId, state: "FINALIZED" });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("settles only a completion receipt with the stored revision and no projection fields", async () => {
    const {
      service,
      input,
      verifyHistoryRead,
      tx,
      release,
      locked,
      receipt,
      iat,
    } = fixture();
    tx.safetyOperation.findUniqueOrThrow.mockResolvedValue({
      ...locked,
      state: "CHECKED",
    });
    const completion = {
      ...receipt,
      kind: "CHAT_HISTORY_HANDOFF_COMPLETED",
      dispatchStartedAt: new Date(iat * 1000).toISOString(),
      fenceEpochs: locked.fenceEpochs,
      visibilityRevision: revision,
      payloadHash: "d".repeat(64),
      byteLength: 100,
    };
    const witness = {
      state: "HANDOFF_COMPLETED",
      bindingHash: receipt.bindingHash,
      binding: input,
      receipt: completion,
    };
    verifyHistoryRead
      .mockResolvedValueOnce({
        ...witness,
        receipt: { ...completion, visibilityRevision: "b".repeat(64) },
      })
      .mockResolvedValueOnce({
        ...witness,
        receipt: { ...completion, displayName: "synthetic" },
      })
      .mockResolvedValueOnce(witness);
    const settle = () =>
      service.settleHistoryRead(caller(scopes.settle), input.operationId);
    await expect(settle()).rejects.toThrow(
      "History handoff receipt does not match its grant",
    );
    await expect(settle()).rejects.toThrow(
      "History terminal journal binding is invalid",
    );
    expect(release).not.toHaveBeenCalled();
    await expect(settle()).resolves.toMatchObject({ state: "FINALIZED" });
    expect(release).toHaveBeenCalledTimes(1);
  });
});
