import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import { AccountManagementService } from "./account-management";
import { CanonicalAuthService } from "./canonical-auth.service";
import { AccountDeletionController } from "./account-deletion.controller";

describe("restricted account management", () => {
  const env = process.env;
  beforeEach(() => {
    process.env = {
      ...env,
      ACCOUNT_LIFECYCLE_V3_ENABLED: "true",
      ACCOUNT_LIFECYCLE_AUTH_URL: "http://127.0.0.1:5001",
      ACCOUNT_LIFECYCLE_PROFILE_URL: "http://127.0.0.1:5002",
      ACCOUNT_LIFECYCLE_KEYS: JSON.stringify(
        Object.fromEntries(
          ["auth", "profile", "operator", "snapshot"].map((role) => [
            role,
            {
              active: "local",
              keys: { local: randomBytes(32).toString("hex") },
            },
          ]),
        ),
      ),
    };
  });
  afterEach(() => {
    process.env = env;
  });
  const subject = randomUUID();
  const requestId = randomUUID();
  const session = {
    subject,
    audience: "auth-account-management",
    expires: Math.floor(Date.now() / 1000) + 300,
    credential: "e".repeat(64),
  };
  const header = "Bearer " + randomBytes(32).toString("base64url");
  const job = {
    subject,
    request_id: requestId,
    decision_id: randomUUID(),
    permanent_id: randomUUID(),
    voluntary: "PENDING_DELETION",
  };
  function setup() {
    const verify = jest
      .fn()
      .mockResolvedValue({ subject, credential: session.credential });
    const mailbox = jest.fn().mockResolvedValue("OK");
    const redis = {
      get: jest.fn().mockResolvedValue(session),
      set: jest.fn(),
      getClient: () => ({ set: mailbox }),
      checkRateLimit: jest.fn().mockResolvedValue({ allowed: true }),
    };
    const query = jest
      .fn()
      .mockResolvedValue([
        { result: { version: 3, revision: 7, state: "PENDING_DELETION" } },
      ]);
    const writer = {
      $queryRaw: jest.fn().mockResolvedValue([{ allowed: true }]),
    };
    const results: unknown[] = [];
    const runAccountMutation = jest.fn(
      async ({ commit }: { commit: (tx: unknown) => Promise<unknown> }) => {
        const result = await commit({ $queryRaw: query });
        results.push(result);
        return result;
      },
    );
    const deletion = { requestDeletion: jest.fn() };
    const service = new AccountManagementService(
      { verifyManagementCredentials: verify } as never,
      redis as never,
      {} as never,
      writer as never,
      { runAccountMutation } as never,
      deletion as never,
      { get: () => true } as never,
    );
    return {
      service,
      verify,
      redis,
      writer,
      runAccountMutation,
      deletion,
      query,
      results,
      mailbox,
    };
  }
  it("refuses disabled and production management before checking an identity", async () => {
    const x = setup();
    process.env.ACCOUNT_LIFECYCLE_V3_ENABLED = "false";
    await expect(x.service.login({})).rejects.toBeInstanceOf(NotFoundException);
    process.env.ACCOUNT_LIFECYCLE_V3_ENABLED = "true";
    process.env.NODE_ENV = "production";
    await expect(x.service.login({})).rejects.toThrow(
      "Invalid lifecycle environment",
    );
    expect(x.verify).not.toHaveBeenCalled();
  });
  it("creates only a narrow short-lived session and makes no lifecycle change on verified login", async () => {
    const x = setup();
    const response = await x.service.login({
      email: "person@example.test",
      password: "synthetic",
    });
    expect(Object.keys(response).sort()).toEqual([
      "expiresIn",
      "managementToken",
    ]);
    expect(x.redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^auth-account-management:[a-f0-9]{64}$/),
      expect.objectContaining({ audience: "auth-account-management", subject }),
      300,
    );
    expect(x.runAccountMutation).not.toHaveBeenCalled();
  });
  it.each([
    { ...session, audience: "r3-api" },
    { ...session, expires: 0 },
    null,
  ])("denies an invalid management credential", async (value) => {
    const x = setup();
    x.redis.get.mockResolvedValue(value);
    await expect(
      x.service.change("DEACTIVATE", header, randomUUID(), { confirm: true }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(x.runAccountMutation).not.toHaveBeenCalled();
  });
  it.each([
    {},
    { confirm: false },
    { confirm: "true" },
    { confirm: true, subject: randomUUID() },
    { confirm: true, now: "2001-01-01" },
  ])("rejects missing intent and client-selected authority", async (body) => {
    const x = setup();
    await expect(
      x.service.change("REACTIVATE", header, randomUUID(), body),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(x.runAccountMutation).not.toHaveBeenCalled();
  });
  it("records account revision separately from protocol version and does not start permanent work", async () => {
    const x = setup();
    const operationId = randomUUID();
    await expect(
      x.service.change("REQUEST_DELETION", header, operationId, {
        confirm: true,
        disposition: "PUBLIC_CONTRIBUTIONS_DELETE",
      }),
    ).resolves.toMatchObject({ revision: 7 });
    expect(x.runAccountMutation).toHaveBeenCalledWith(
      expect.objectContaining({ subjectId: subject, operationId }),
    );
    expect(x.results).toEqual([
      {
        revision: 7,
        decision: { version: 3, revision: 7, state: "PENDING_DELETION" },
      },
    ]);
    expect(x.deletion.requestDeletion).not.toHaveBeenCalled();
  });
  function sqlCall(mock: jest.Mock, index: number) {
    const calls = mock.mock.calls as unknown as Array<
      [TemplateStringsArray, ...unknown[]]
    >;
    return calls[index][0].join("");
  }
  it("reports accepted protective intent as pending while its resource is held", async () => {
    const x = setup();
    process.env.NODE_ENV = "test";
    process.env.UP43CR2_ENABLED = "true";
    const operationId = randomUUID();
    x.runAccountMutation.mockImplementationOnce(async (input: unknown) => {
      const { authorize } = input as { authorize: () => Promise<boolean> };
      expect(await authorize()).toBe(true);
      throw new ConflictException(
        "Account mutation is durably waiting for its SOC resource",
      );
    });
    await expect(
      x.service.change("DEACTIVATE", header, operationId, { confirm: true }),
    ).resolves.toEqual({ state: "PROTECTIVE_ACTION_PENDING", operationId });
    expect(x.query).not.toHaveBeenCalled();
    expect(sqlCall(x.writer.$queryRaw, 0)).toContain("auth_protective_accept");
  });
  it("uses the scoped protective apply path only under the test gate", async () => {
    const x = setup();
    process.env.NODE_ENV = "test";
    process.env.UP43CR2_ENABLED = "true";
    await x.service.change("REQUEST_DELETION", header, randomUUID(), {
      confirm: true,
      disposition: "PUBLIC_CONTRIBUTIONS_ANONYMIZE",
    });
    expect(sqlCall(x.query, 0)).toContain("auth_protective_apply");
    process.env.NODE_ENV = "development";
    await x.service.change("DEACTIVATE", header, randomUUID(), {
      confirm: true,
    });
    expect(sqlCall(x.query, 1)).toContain("auth_lifecycle_apply");
  });
  it("requires the authenticated subject for withdrawal", async () => {
    const x = setup();
    process.env.NODE_ENV = "test";
    process.env.UP43CR2_ENABLED = "true";
    x.writer.$queryRaw.mockResolvedValue([{ withdrawn: true }]);
    await expect(
      x.service.withdrawProtective(header, randomUUID()),
    ).resolves.toEqual({ withdrawn: true });
    expect(sqlCall(x.writer.$queryRaw, 0)).toContain(
      "auth_protective_withdraw",
    );
  });
  it("delivers only through the local sink and keeps raw secrets out of the SOC command and SQL", async () => {
    const x = setup();
    const result = await x.service.challenge(header, { requestId });
    expect(Object.keys(result)).toEqual(["challengeId"]);
    const [key, token] = x.mailbox.mock.calls[0] as [string, string];
    expect(key).toEqual("auth:local:challenge:" + result.challengeId);
    x.query.mockResolvedValue([{ result: { denied: "challenge" } }]);
    await expect(
      x.service.change("CANCEL_DELETION", header, randomUUID(), {
        ...result,
        requestId,
        token,
        confirm: true,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      JSON.stringify([
        x.runAccountMutation.mock.calls,
        x.writer.$queryRaw.mock.calls,
        x.query.mock.calls,
      ]).includes(token),
    ).toBe(false);
  });
  it("will not start permanent work for a stale claim or mismatched decision", async () => {
    const x = setup();
    x.writer.$queryRaw.mockResolvedValue([job, job]);
    x.query
      .mockResolvedValueOnce([{ result: { denied: "state" } }])
      .mockResolvedValueOnce([
        {
          result: {
            state: "DELETION_IN_PROGRESS",
            terminalOperationId: randomUUID(),
          },
        },
      ]);
    await x.service.finalizeDue();
    expect(x.deletion.requestDeletion).not.toHaveBeenCalled();
  });
  it("passes only the committed permanent ID and resumes after a crash before PREPARING", async () => {
    const x = setup();
    x.writer.$queryRaw
      .mockResolvedValueOnce([job])
      .mockResolvedValueOnce([{ ...job, voluntary: "DELETION_IN_PROGRESS" }]);
    x.query.mockResolvedValue([
      {
        result: {
          state: "DELETION_IN_PROGRESS",
          terminalOperationId: job.permanent_id,
        },
      },
    ]);
    await x.service.finalizeDue();
    await x.service.finalizeDue();
    expect(x.runAccountMutation).toHaveBeenCalledTimes(1);
    expect(x.deletion.requestDeletion.mock.calls).toEqual([
      [subject, job.permanent_id],
      [subject, job.permanent_id],
    ]);
  });
  it("closes new legacy starts while preserving authenticated permanent retries", async () => {
    const x = setup();
    const legacy = new AccountDeletionController(x.deletion as never);
    await expect(
      legacy.requestDeletion(
        { headers: {}, user: { subject } as never, sessionId: randomUUID() },
        randomUUID(),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(x.deletion.requestDeletion).not.toHaveBeenCalled();
    await legacy.requestDeletion(
      { headers: {}, deletionRetrySubject: subject },
      job.permanent_id,
    );
    expect(x.deletion.requestDeletion).toHaveBeenCalledWith(
      subject,
      job.permanent_id,
    );
  });
  it("rejects a second refresh that receives the first caller's committed SOC receipt", async () => {
    const sessionId = randomUUID();
    const db = {
      identitySession: {
        findUnique: jest.fn().mockResolvedValue({
          id: sessionId,
          userId: subject,
          expiresAt: new Date(Date.now() + 60000),
          revokedAt: null,
        }),
      },
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: subject }]),
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: subject,
          email: "example@example.test",
          username: "test",
          accountStatus: "ACTIVE",
          isVerified: true,
        }),
      },
      identitySession: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    let committed: Promise<unknown> | undefined;
    const safety = {
      runAccountMutation: ({
        commit,
      }: {
        commit: (tx: unknown) => Promise<unknown>;
      }) => {
        committed ??= commit(tx);
        return committed;
      },
    };
    const service = new CanonicalAuthService(
      db as never,
      { sign: () => "opaque" } as never,
      { get: () => randomBytes(32).toString("hex") } as never,
      {} as never,
      {} as never,
      {} as never,
      safety as never,
    );
    const token = randomBytes(32).toString("hex");
    const responses = await Promise.allSettled([
      service.refresh(token),
      service.refresh(token),
    ]);
    expect(responses.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(tx.identitySession.updateMany).toHaveBeenCalledTimes(1);
  });
});
