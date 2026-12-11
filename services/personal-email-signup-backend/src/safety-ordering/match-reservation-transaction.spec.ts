import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { AuthSafetyPrismaService } from "../../prisma/prisma.module";
import type { ChatMatchJournalClient } from "./chat-match-journal.client";
import type { ProfilePairStateClient } from "./profile-pair-state.client";
import type { MatchReservationDto } from "./safety-ordering.dto";
import { SafetyCaller, SafetyOrderingService } from "./safety-ordering.service";

const uuid = (suffix: string) => `00000000-0000-4000-8000-0000000000${suffix}`;
const participants = [
  {
    authSubject: uuid("01"),
    searchId: uuid("03"),
    generation: "1",
    originatingSessionId: uuid("05"),
  },
  {
    authSubject: uuid("02"),
    searchId: uuid("04"),
    generation: "2",
    originatingSessionId: uuid("06"),
  },
];
const input: MatchReservationDto = {
  operationId: uuid("07"),
  proposalId: uuid("08"),
  chatOperationId: uuid("09"),
  participants,
};
const caller: SafetyCaller = {
  id: "chat-backend-service",
  audience: "auth-safety-ordering",
  scope: "safety:operations:match:reserve",
};

type Operation = ReturnType<typeof operationRow>;

function operationRow(state: string) {
  const subjects = participants.map((entry) => entry.authSubject);
  const resourceKeys = [
    ...subjects.map((subject) => `account:${subject}`),
    `pair:${subjects.join(":")}`,
  ];
  return {
    id: input.operationId,
    operationType: "MATCH",
    callerServiceId: caller.id,
    state,
    subjects,
    resourceKeys,
    fenceEpochs: Object.fromEntries(resourceKeys.map((key) => [key, "3"])),
    waiterTickets: {},
    createdAt: new Date("2026-11-26T00:00:00.000Z"),
    updatedAt: new Date("2026-11-26T00:00:00.000Z"),
    failureCode: null,
    sourceRevisions: null as unknown,
    sourceReceipt: null,
    chatReceipt: null,
    requestMetadata: {
      proposalId: input.proposalId,
      chatOperationId: input.chatOperationId,
      participants,
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function returnedPermit(response: unknown): unknown {
  if (response && typeof response === "object" && "matchPermit" in response) {
    return response.matchPermit;
  }
  throw new Error("MATCH response is missing the permit field");
}

function fixture(initialState = "HELD") {
  let committed = operationRow(initialState);
  let transactionView = committed;
  let afterCallback = (): Promise<void> => Promise.resolve();
  const update = jest.fn(({ data }: { data: Partial<Operation> }) => {
    transactionView = { ...transactionView, ...data };
    return Promise.resolve(transactionView);
  });
  const tx = {
    safetyOperation: {
      update,
      findUnique: jest.fn(() => Promise.resolve(transactionView)),
    },
  };
  const transaction = jest.fn(
    async (work: (client: typeof tx) => Promise<unknown>) => {
      transactionView = committed;
      const result = await work(tx);
      await afterCallback();
      committed = transactionView;
      return result;
    },
  );
  const sessionRows = participants.map(
    ({ originatingSessionId, authSubject }) => ({
      id: originatingSessionId,
      userId: authSubject,
      revokedAt: null as Date | null,
      expiresAt: new Date("2100-01-01T00:00:00.000Z"),
    }),
  );
  const readPairState = jest.fn().mockResolvedValue({
    aBlockedB: false,
    bBlockedA: false,
    pairRevision: "42",
    mappingIdentityHash: "a".repeat(64),
    readConsistency: "PRIMARY",
  });
  const inspectProposal = jest.fn().mockResolvedValue(participants);
  const service = new SafetyOrderingService(
    {
      $transaction: transaction,
      // An independent connection cannot see uncommitted writes made through tx.
      safetyOperation: {
        findUnique: jest.fn(() => Promise.resolve(committed)),
      },
      user: {
        findMany: jest.fn().mockResolvedValue(
          participants.map(({ authSubject }, index) => ({
            id: authSubject,
            accountStatus: "ACTIVE",
            accountStatusVersion: index + 5,
            isVerified: true,
          })),
        ),
      },
      identitySession: { findMany: jest.fn().mockResolvedValue(sessionRows) },
    } as unknown as AuthSafetyPrismaService,
    { readPairState } as unknown as ProfilePairStateClient,
    { inspectProposal } as unknown as ChatMatchJournalClient,
  );
  // The registered campaign exercises real resource acquisition. This fixture
  // isolates the second transaction without mocking DTO or permit construction.
  const internals = service as unknown as {
    createOperation: (...args: unknown[]) => Promise<Operation>;
    lockOperation: (...args: unknown[]) => Promise<{ state: string }>;
    lockResources: (...args: unknown[]) => Promise<
      {
        resource_key: string;
        owner_operation_id: string;
        fence_epoch: bigint;
      }[]
    >;
    denyMatchReservation: (
      caller: unknown,
      operation: unknown,
      code: string,
    ) => Promise<{ state: string; failureCode: string }>;
    markMatchSourceUnavailable: (...args: unknown[]) => Promise<void>;
    matchPermitForOperation: (operation: unknown) => unknown;
  };
  jest
    .spyOn(internals, "createOperation")
    .mockImplementation(() => Promise.resolve(committed));
  jest
    .spyOn(internals, "lockOperation")
    .mockImplementation(() => Promise.resolve({ state: committed.state }));
  const lockResources = jest
    .spyOn(internals, "lockResources")
    .mockImplementation(() =>
      Promise.resolve(
        committed.resourceKeys.map((key) => ({
          resource_key: key,
          owner_operation_id: input.operationId,
          fence_epoch: 3n,
        })),
      ),
    );
  const denied = jest
    .spyOn(internals, "denyMatchReservation")
    .mockImplementation((_caller, _operation, code) =>
      Promise.resolve({ state: "DENIED", failureCode: code }),
    );
  const unavailable = jest
    .spyOn(internals, "markMatchSourceUnavailable")
    .mockResolvedValue();
  const constructPermit = jest.spyOn(internals, "matchPermitForOperation");
  return {
    service,
    transaction,
    update,
    constructPermit,
    lockResources,
    inspectProposal,
    sessionRows,
    denied,
    unavailable,
    readPairState,
    committed: () => committed,
    afterCallback: (action: () => Promise<void>) => {
      afterCallback = action;
    },
  };
}

describe("MATCH reservation committed transaction response", () => {
  const environment = process.env;
  beforeEach(() => {
    process.env = {
      ...environment,
      NODE_ENV: "test",
      AUTH_MATCH_SOURCE_CHECK_ENABLED: "true",
      AUTH_MATCH_SOURCE_CHECK_TEST_MODE: "true",
      AUTH_MATCH_COMMITMENT_ENABLED: "true",
      AUTH_MATCH_COMMITMENT_TEST_MODE: "true",
    };
  });
  afterEach(() => {
    process.env = environment;
    jest.restoreAllMocks();
  });

  it("issues an exact-bound permit on the first fresh successful source check", async () => {
    const test = fixture();
    const response: unknown = await test.service.reserveMatch(caller, input);
    const permitIdPattern: unknown = expect.stringMatching(/^[0-9a-f]{64}$/);
    expect(test.committed().state).toBe("CHECKED");
    expect(response).toMatchObject({
      state: "CHECKED",
      sourceCheckPassed: true,
      sourceCheckReused: false,
      permitIssued: true,
      matchPermit: {
        operationId: input.operationId,
        proposalId: input.proposalId,
        chatOperationId: input.chatOperationId,
        participants,
        resourceKeys: test.committed().resourceKeys,
        fenceEpochs: test.committed().fenceEpochs,
        sourceRevisions: {
          profile: { pairRevision: "42" },
          eligibility: {
            sessions: Object.fromEntries(
              participants.map(({ authSubject, originatingSessionId }) => [
                authSubject,
                { sessionId: originatingSessionId, active: true },
              ]),
            ),
          },
        },
        permitId: permitIdPattern,
        testOnly: true,
      },
    });
  });

  it("waits for the transaction resolution before constructing a permit", async () => {
    const callbackReturned = deferred();
    const commit = deferred();
    const test = fixture();
    test.afterCallback(() => {
      callbackReturned.resolve();
      return commit.promise;
    });
    const response = test.service.reserveMatch(caller, input);
    await callbackReturned.promise;
    try {
      expect(test.committed().state).toBe("HELD");
      expect(test.constructPermit).not.toHaveBeenCalled();
    } finally {
      commit.resolve();
    }
    await expect(response).resolves.toMatchObject({ permitIssued: true });
  });

  it("withholds successful authorization when the transaction callback returns but commit fails", async () => {
    const test = fixture();
    test.afterCallback(() => Promise.reject(new Error("commit failed")));
    await expect(test.service.reserveMatch(caller, input)).rejects.toThrow(
      "commit failed",
    );
    expect(test.committed().state).toBe("HELD");
    expect(test.constructPermit).not.toHaveBeenCalled();
  });

  it("replays the same permit without rewriting committed authority after a lost reply", async () => {
    const test = fixture();
    // Drop the first response at the caller, then retry the same immutable operation.
    const first: unknown = await test.service.reserveMatch(caller, input);
    const replay: unknown = await test.service.reserveMatch(caller, input);
    expect(first).toMatchObject({
      permitIssued: true,
      sourceCheckReused: false,
    });
    expect(replay).toMatchObject({
      permitIssued: true,
      sourceCheckReused: true,
    });
    expect(returnedPermit(replay)).toMatchObject({
      proposalId: input.proposalId,
    });
    expect(returnedPermit(replay)).toEqual(returnedPermit(first));
    expect(test.update).toHaveBeenCalledTimes(1);
  });

  it("reuses the first committed authority when a duplicate overlaps the source check", async () => {
    const test = fixture();
    const firstRead = deferred();
    const resumeFirst = deferred();
    test.readPairState.mockImplementationOnce(async () => {
      firstRead.resolve();
      await resumeFirst.promise;
      return {
        aBlockedB: false,
        bBlockedA: false,
        pairRevision: "43",
        mappingIdentityHash: "b".repeat(64),
        readConsistency: "PRIMARY",
      };
    });
    const first = test.service.reserveMatch(caller, input);
    await firstRead.promise;
    const winner: unknown = await test.service.reserveMatch(caller, input);
    resumeFirst.resolve();
    const duplicate: unknown = await first;
    expect(winner).toMatchObject({
      permitIssued: true,
      sourceCheckReused: false,
    });
    expect(duplicate).toMatchObject({
      permitIssued: true,
      sourceCheckReused: true,
      matchPermit: returnedPermit(winner),
    });
    expect(test.transaction).toHaveBeenCalledTimes(2);
    expect(test.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["REQUESTED", "WAITING"],
    ["FINALIZED", "NOT_CHECKED"],
  ])("keeps %s operations permit-free", async (state, sourceCheckStatus) => {
    const test = fixture(state);
    await expect(
      test.service.reserveMatch(caller, input),
    ).resolves.toMatchObject({
      state,
      sourceCheckStatus,
      permitIssued: false,
    });
    expect(test.transaction).not.toHaveBeenCalled();
  });

  it("refuses the source check when Profile state is unavailable", async () => {
    const test = fixture();
    test.readPairState.mockRejectedValueOnce(new Error("Profile unavailable"));
    await expect(
      test.service.reserveMatch(caller, input),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(test.unavailable).toHaveBeenCalledWith(input.operationId);
    expect(test.constructPermit).not.toHaveBeenCalled();
  });

  it("denies a revoked originating session", async () => {
    const test = fixture();
    test.sessionRows[0].revokedAt = new Date();
    await expect(
      test.service.reserveMatch(caller, input),
    ).resolves.toMatchObject({
      state: "DENIED",
      failureCode: "ORIGINATING_SESSION_INACTIVE_OR_MISMATCHED",
      permitIssued: false,
    });
    expect(test.constructPermit).not.toHaveBeenCalled();
  });

  it("rejects a generation different from the authoritative proposal", async () => {
    const test = fixture();
    test.inspectProposal.mockResolvedValueOnce([
      { ...participants[0], generation: "3" },
      participants[1],
    ]);
    await expect(
      test.service.reserveMatch(caller, input),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(test.transaction).not.toHaveBeenCalled();
  });

  it("rejects a stale fence under the checked transaction", async () => {
    const test = fixture();
    test.lockResources.mockResolvedValueOnce(
      test.committed().resourceKeys.map((key) => ({
        resource_key: key,
        owner_operation_id: input.operationId,
        fence_epoch: 4n,
      })),
    );
    await expect(test.service.reserveMatch(caller, input)).rejects.toThrow(
      /fencing epoch/,
    );
    expect(test.update).not.toHaveBeenCalled();
    expect(test.constructPermit).not.toHaveBeenCalled();
  });
});
