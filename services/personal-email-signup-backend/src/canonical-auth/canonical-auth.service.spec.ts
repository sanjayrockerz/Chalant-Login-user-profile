import {
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { UserAccountStatus } from "@prisma/client";
import {
  AuthSafetyPrismaService,
  PrismaService,
} from "../../prisma/prisma.module";
import { ConfigService } from "../config/config.service";
import { EmailService } from "../email/email.service";
import { RedisService } from "../redis/redis.service";
import { SafetyOrderingService } from "../safety-ordering/safety-ordering.service";
import { PasswordPolicyService } from "../security/password-policy/password-policy.service";
import { CanonicalAuthService } from "./canonical-auth.service";

async function createAuthService({
  prisma,
  jwt = {},
  config = {},
  passwordPolicy = {},
  email = {},
  redis = {},
  safetyOrdering,
  safetyPrisma,
}: {
  prisma: object;
  jwt?: object;
  config?: object;
  passwordPolicy?: object;
  email?: object;
  redis?: object;
  safetyOrdering?: object;
  safetyPrisma?: object;
}) {
  const module = await Test.createTestingModule({
    providers: [
      CanonicalAuthService,
      { provide: PrismaService, useValue: prisma },
      { provide: JwtService, useValue: jwt },
      { provide: ConfigService, useValue: config },
      { provide: PasswordPolicyService, useValue: passwordPolicy },
      { provide: EmailService, useValue: email },
      { provide: RedisService, useValue: redis },
      ...(safetyOrdering
        ? [{ provide: SafetyOrderingService, useValue: safetyOrdering }]
        : []),
      ...(safetyPrisma
        ? [{ provide: AuthSafetyPrismaService, useValue: safetyPrisma }]
        : []),
    ],
  }).compile();
  return module.get(CanonicalAuthService);
}

describe("CanonicalAuthService email verification", () => {
  const user = {
    id: "00000000-0000-4000-8000-000000000001",
    username: "new_user",
    email: "new@example.test",
    isVerified: false,
    accountStatus: UserAccountStatus.ACTIVE,
  };

  async function createService() {
    const createProvisioningEvent = jest.fn().mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000002",
    });
    const config = {
      get: jest.fn((key: string) => {
        const values: Record<string, unknown> = {
          EMAIL_VERIFICATION_TOKEN_TTL_SECONDS: 86400,
          EMAIL_DELIVERY_ENABLED: false,
          JWT_SECRET: "test-secret",
        };
        return values[key];
      }),
    };
    const prisma = {
      user: {
        update: jest.fn().mockResolvedValue({
          ...user,
          isVerified: true,
        }),
      },
    };
    const registrationTx = {
      user: { create: jest.fn().mockResolvedValue(user) },
      outboxEvent: { create: createProvisioningEvent },
    };
    const safetyPrisma = {
      $transaction: jest.fn(
        (callback: (tx: typeof registrationTx) => Promise<unknown>) =>
          callback(registrationTx),
      ),
    };
    const redis = {
      set: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockResolvedValue(user.id),
      del: jest.fn().mockResolvedValue(1),
      getAndDelete: jest.fn().mockResolvedValue(user.id),
    };
    const passwordPolicy = {
      evaluate: jest.fn().mockResolvedValue({
        compliant: true,
        hash: "$2b$10$test-hash",
        violations: [],
      }),
    };
    const email = { sendVerificationEmail: jest.fn() };

    const verifyTx = {
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: user.id, isVerified: false }),
        update: prisma.user.update,
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ ...user, isVerified: true }),
      },
    };
    const service = await createAuthService({
      prisma,
      config,
      passwordPolicy,
      email,
      redis,
      safetyOrdering: {
        runAccountMutation: jest.fn(
          ({ commit }: { commit: (tx: typeof verifyTx) => Promise<unknown> }) =>
            commit(verifyTx),
        ),
      },
      safetyPrisma,
    });
    return {
      service,
      config,
      prisma,
      safetyPrisma,
      redis,
      email,
      createProvisioningEvent,
    };
  }

  it("stores a one-time verification token without issuing a session", async () => {
    const { service, redis, email } = await createService();

    const result = await service.register({
      email: user.email,
      password: "A sufficiently strong password 2026!",
    });

    expect(result.status).toBe("verification_required");
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^canonical:email-verification:[a-f0-9]{64}$/),
      user.id,
      86400,
    );
    expect(email.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it("stores Chat profile provisioning intent in the user creation transaction", async () => {
    const { service, safetyPrisma, createProvisioningEvent } =
      await createService();

    await service.register({
      email: user.email,
      password: "A sufficiently strong password 2026!",
    });

    expect(safetyPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(createProvisioningEvent).toHaveBeenCalledWith({
      data: {
        eventType: "chat.profile.provision.v1",
        aggregateId: user.id,
        payload: { authUserId: user.id },
      },
    });
  });

  it("atomically consumes the token and marks the canonical user verified", async () => {
    const { service, prisma, redis } = await createService();

    const result = await service.verifyEmail("opaque-verification-token");

    expect(redis.get).toHaveBeenCalledWith(
      expect.stringMatching(/^canonical:email-verification:[a-f0-9]{64}$/),
    );
    expect(redis.del).toHaveBeenCalledWith(
      expect.stringMatching(/^canonical:email-verification:[a-f0-9]{64}$/),
    );
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: user.id },
        data: { isVerified: true },
      }),
    );
    expect(result.status).toBe("verified");
  });
});

describe("CanonicalAuthService provider credential revocation", () => {
  it("holds the account SOC resource through provider unlink", async () => {
    const userId = "00000000-0000-4000-8000-000000000031";
    const identityId = "00000000-0000-4000-8000-000000000032";
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const transaction = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          passwordCredential: { userId },
          identityLinks: [{ id: identityId, provider: "GOOGLE" }],
        }),
      },
      userIdentity: { deleteMany },
    };
    const runAccountMutation = jest.fn(
      ({ commit }: { commit: (tx: typeof transaction) => Promise<unknown> }) =>
        commit(transaction),
    );
    const prisma = {
      userIdentity: {
        findFirst: jest.fn().mockResolvedValue({ id: identityId }),
      },
    };
    const service = await createAuthService({
      prisma,
      safetyOrdering: { runAccountMutation },
    });

    await service.unlinkProvider(userId, "GOOGLE");

    const commandHash: unknown = expect.stringMatching(/^[a-f0-9]{64}$/);
    expect(runAccountMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectId: userId,
        commandHash,
      }),
    );
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: identityId, userId, provider: "GOOGLE" },
    });
  });
});

describe("CanonicalAuthService canonical access token validation", () => {
  const subject = "00000000-0000-4000-8000-000000000011";
  const sessionId = "00000000-0000-4000-8000-000000000012";
  const expiry = Math.floor(Date.now() / 1000) + 300;

  const row = {
    id: subject,
    sessionId,
    expiresAt: new Date((expiry + 300) * 1000),
    username: "canonical_user",
    email: "canonical@example.test",
    isVerified: true,
    accountStatus: UserAccountStatus.ACTIVE as UserAccountStatus,
  };

  async function createValidationService(
    overrides: { verify?: jest.Mock } = {},
  ) {
    const jwt = {
      verify:
        overrides.verify ??
        jest.fn().mockReturnValue({
          sub: subject,
          sid: sessionId,
          typ: "canonical-access",
          exp: expiry,
        }),
    };
    const prisma = {
      $queryRaw: jest.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
        const statement = sql.join("?");
        if (statement.includes("public.auth_lifecycle_current")) {
          expect(values).toContain(sessionId);
          expect(values).toContain(subject);
          return Promise.resolve([{ restricted: false }]);
        }
        expect(statement).toContain('JOIN public."User"');
        expect(statement).toContain("s.revoked_at IS NULL");
        expect(values).toEqual([sessionId, subject]);
        return Promise.resolve([row]);
      }),
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const service = await createAuthService({ prisma, jwt });
    return { service, jwt, prisma };
  }

  it("pins verification to the canonical HS256 issuer and audience and returns expiry", async () => {
    const { service, jwt, prisma } = await createValidationService();

    const context = await service.authenticateAccessTokenContext("signed.jwt");

    expect(jwt.verify).toHaveBeenCalledWith("signed.jwt", {
      issuer: "r3-canonical-identity",
      audience: "r3-api",
      algorithms: ["HS256"],
    });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.accountDeletionTombstone.findUnique).toHaveBeenCalledWith({
      where: { authSubject: subject },
      select: { authSubject: true },
    });
    expect(context).toEqual({
      principal: {
        subject,
        email: row.email,
        emailVerified: true,
        accountStatus: UserAccountStatus.ACTIVE,
      },
      sessionId,
      accessTokenExpiresAt: expiry,
    });
  });

  it("keeps separate opening, tombstone and closing session evidence on the local path", async () => {
    const env = process.env;
    try {
      process.env = {
        ...env,
        NODE_ENV: "test",
        ACCOUNT_LIFECYCLE_V3_ENABLED: "true",
        AUTH_LOCAL_READS_V2: "true",
      };
      const { service, prisma } = await createValidationService();
      await expect(
        service.authenticateAccessTokenContext("signed.jwt"),
      ).resolves.toMatchObject({ sessionId });
      const raw = prisma.$queryRaw.mock;
      const tombstone =
        prisma.accountDeletionTombstone.findUnique.mock.invocationCallOrder[0];
      expect(raw.invocationCallOrder[0]).toBeLessThan(tombstone);
      expect(tombstone).toBeLessThan(raw.invocationCallOrder[1]);
      const sql = raw.calls[1][0].join("?");
      expect(sql.match(/public\.auth_lifecycle_current/g)).toHaveLength(1);
      for (const part of [
        "c.event->>'state'='ACTIVE'",
        "c.eligible",
        "i.id=?::uuid",
        "i.user_id=c.subject",
        "i.revoked_at IS NULL",
        "clock_timestamp()",
        "ACCOUNT_DELETION_V1",
        "RECOVERY_REQUIRED",
      ])
        expect(sql).toContain(part);
      for (const closing of [
        [],
        [{ restricted: true }],
        [{ restricted: false }, { restricted: true }],
      ]) {
        prisma.$queryRaw
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce(closing);
        await expect(
          service.authenticateAccessTokenContext("signed.jwt"),
        ).rejects.toThrow(UnauthorizedException);
      }
      process.env.NODE_ENV = "production";
      await expect(
        service.authenticateAccessTokenContext("signed.jwt"),
      ).rejects.toThrow(ServiceUnavailableException);
    } finally {
      process.env = env;
    }
  });

  it("rejects tokens without a numeric expiry", async () => {
    const { service } = await createValidationService({
      verify: jest.fn().mockReturnValue({
        sub: subject,
        sid: sessionId,
        typ: "canonical-access",
      }),
    });

    await expect(
      service.authenticateAccessTokenContext("missing-exp.jwt"),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([
    ["missing or revoked session", []],
    ["duplicate", [row, row]],
    ["wrong subject", [{ ...row, id: sessionId }]],
    ["wrong session", [{ ...row, sessionId: subject }]],
    ["expired session", [{ ...row, expiresAt: new Date(0) }]],
    ["unverified", [{ ...row, isVerified: false }]],
    ["suspended", [{ ...row, accountStatus: UserAccountStatus.SUSPENDED }]],
    ["disabled", [{ ...row, accountStatus: UserAccountStatus.DISABLED }]],
  ] as const)("rejects %s at the joined observation", async (_fault, rows) => {
    const { service, prisma } = await createValidationService();
    prisma.$queryRaw.mockResolvedValueOnce([...rows]);
    await expect(
      service.authenticateAccessTokenContext("signed.jwt"),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.accountDeletionTombstone.findUnique).not.toHaveBeenCalled();
  });

  it("rejects tombstones and restrictive or missing closing evidence", async () => {
    const { service, prisma } = await createValidationService();
    prisma.accountDeletionTombstone.findUnique.mockResolvedValueOnce({
      authSubject: subject,
    });
    await expect(
      service.authenticateAccessTokenContext("signed.jwt"),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    for (const closing of [[{ restricted: true }], []]) {
      prisma.$queryRaw
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce(closing);
      await expect(
        service.authenticateAccessTokenContext("signed.jwt"),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
    await expect(
      service.authenticateAccessTokenContext("signed.jwt"),
    ).resolves.toMatchObject({ sessionId });
  });

  it("fails closed if the token expires while checking lifecycle", async () => {
    const { service, prisma } = await createValidationService();
    const clock = jest.spyOn(Date, "now");
    try {
      prisma.$queryRaw
        .mockResolvedValueOnce([row])
        .mockImplementationOnce(() => {
          clock.mockReturnValue(expiry * 1000);
          return Promise.resolve([{ restricted: false }]);
        });
      await expect(
        service.authenticateAccessTokenContext("signed.jwt"),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects a malformed subject before database access", async () => {
    const { service, prisma } = await createValidationService({
      verify: jest.fn().mockReturnValue({
        sub: "malformed",
        sid: sessionId,
        typ: "canonical-access",
        exp: expiry,
      }),
    });
    await expect(
      service.authenticateAccessTokenContext("signed.jwt"),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(["joined", "closing"])(
    "preserves unavailability on a %s database timeout",
    async (phase) => {
      const { service, prisma } = await createValidationService();
      if (phase === "closing") prisma.$queryRaw.mockResolvedValueOnce([row]);
      prisma.$queryRaw.mockRejectedValueOnce(new Error("database timeout"));
      await expect(
        service.authenticateAccessTokenContext("signed.jwt"),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    },
  );
});

describe("CanonicalAuthService Chat-scoped access tokens", () => {
  const subject = "00000000-0000-4000-8000-000000000031";
  const sessionId = "00000000-0000-4000-8000-000000000032";
  const expiry = Math.floor(Date.now() / 1000) + 240;

  async function createChatTokenService(
    verify = jest.fn().mockReturnValue({
      sub: subject,
      sid: sessionId,
      jti: "d3b9c5d0-e835-4721-a34a-1b4e4e744836",
      typ: "chat-access",
      iat: Math.floor(Date.now() / 1000) - 10,
      exp: expiry,
    }),
  ) {
    const jwt = { verify, sign: jest.fn().mockReturnValue("chat-scoped.jwt") };
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ restricted: false }]),
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      identitySession: {
        findUnique: jest.fn().mockResolvedValue({
          userId: subject,
          expiresAt: new Date((expiry + 100) * 1000),
          revokedAt: null,
        }),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: subject,
          username: "canonical_user",
          email: "canonical@example.test",
          isVerified: true,
          accountStatus: UserAccountStatus.ACTIVE,
        }),
      },
    };
    const config = { get: jest.fn(() => "test-signing-secret") };
    const service = await createAuthService({ prisma, jwt, config });
    return { service, jwt, prisma };
  }

  it("issues a short-lived token with a distinct Chat audience and unique jti", async () => {
    const { service, jwt, prisma } = await createChatTokenService();
    const issued = await service.issueChatAccessToken(subject, sessionId);

    expect(prisma.identitySession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: sessionId } }),
    );
    const jti: unknown = expect.any(String);
    expect(jwt.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        sub: subject,
        sid: sessionId,
        typ: "chat-access",
        jti,
      }),
      expect.objectContaining({
        issuer: "r3-canonical-identity",
        audience: "chat-backend",
        algorithm: "HS256",
      }),
    );
    expect(issued).toEqual({
      access_token: "chat-scoped.jwt",
      expires_in: 300,
    });
  });

  it("validates only Chat audience tokens against the canonical live session", async () => {
    const { service, jwt } = await createChatTokenService();
    const accessTokenIssuedAt: unknown = expect.any(Number);
    await expect(
      service.authenticateChatAccessTokenContext("chat.jwt"),
    ).resolves.toMatchObject({
      principal: { subject },
      sessionId,
      tokenId: "d3b9c5d0-e835-4721-a34a-1b4e4e744836",
      accessTokenIssuedAt,
      accessTokenExpiresAt: expiry,
    });
    expect(jwt.verify).toHaveBeenCalledWith("chat.jwt", {
      issuer: "r3-canonical-identity",
      audience: "chat-backend",
      algorithms: ["HS256"],
    });
  });

  it("rejects a revoked session and malformed Chat token identity", async () => {
    const revoked = await createChatTokenService();
    revoked.prisma.identitySession.findUnique.mockResolvedValue({
      userId: subject,
      expiresAt: new Date((expiry + 100) * 1000),
      revokedAt: new Date(),
    });
    await expect(
      revoked.service.authenticateChatAccessTokenContext("revoked.jwt"),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const malformed = await createChatTokenService(
      jest.fn().mockReturnValue({
        sub: subject,
        sid: sessionId,
        typ: "canonical-access",
        exp: expiry,
      }),
    );
    await expect(
      malformed.service.authenticateChatAccessTokenContext("wrong-type.jwt"),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe("CanonicalAuthService recent authentication evidence", () => {
  const subject = "00000000-0000-4000-8000-000000000061";
  const sessionId = "00000000-0000-4000-8000-000000000062";

  async function createRecentAuthService(
    reauthenticatedAt: Date | null,
    createdAt: Date,
  ) {
    const prisma = {
      identitySession: {
        findUnique: jest.fn().mockResolvedValue({
          userId: subject,
          createdAt,
          reauthenticatedAt,
          expiresAt: new Date(Date.now() + 60_000),
          revokedAt: null,
          user: { accountStatus: UserAccountStatus.ACTIVE },
        }),
      },
    };
    const service = await createAuthService({ prisma });
    return { service, prisma };
  }

  it("requires recent verified-authentication evidence, not a recently refreshed session", async () => {
    const { service } = await createRecentAuthService(null, new Date());
    await expect(
      service.requireRecentSession(subject, sessionId),
    ).rejects.toThrow("Recent authentication is required");
  });

  it("accepts a recent primary-authentication timestamp even when the session itself is older", async () => {
    const { service } = await createRecentAuthService(
      new Date(Date.now() - 60_000),
      new Date(Date.now() - 24 * 60 * 60 * 1000),
    );
    await expect(
      service.requireRecentSession(subject, sessionId),
    ).resolves.toBeUndefined();
  });
});

describe("CanonicalAuthService refresh rotation", () => {
  it("persists the successor session inside the transaction that consumes the old one", async () => {
    const user = {
      id: "00000000-0000-4000-8000-000000000021",
      username: "refresh_user",
      email: "refresh@example.test",
      isVerified: true,
      accountStatus: UserAccountStatus.ACTIVE,
    };
    const sessionUpdate = jest
      .fn()
      .mockRejectedValue(new Error("database unavailable"));
    const rootSessionCreate = jest.fn().mockResolvedValue({ id: "unexpected" });
    const transaction = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: user.id }]),
      identitySession: {
        updateMany: sessionUpdate,
      },
      user: { findUnique: jest.fn().mockResolvedValue(user) },
    };
    const prisma = {
      identitySession: {
        findUnique: jest.fn().mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000022",
          userId: user.id,
          expiresAt: new Date(Date.now() + 60_000),
          revokedAt: null,
        }),
        create: rootSessionCreate,
      },
      $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) =>
        callback(transaction),
      ),
    };
    const jwt = { sign: jest.fn().mockReturnValue("access-token") };
    const config = { get: jest.fn().mockReturnValue("test-signing-secret") };
    const service = await createAuthService({
      prisma,
      jwt,
      config,
      safetyOrdering: {
        runAccountMutation: jest.fn(
          ({
            commit,
          }: {
            commit: (tx: typeof transaction) => Promise<unknown>;
          }) => commit(transaction),
        ),
      },
    });

    await expect(service.refresh("old-refresh-token")).rejects.toThrow(
      "database unavailable",
    );

    expect(sessionUpdate).toHaveBeenCalledTimes(1);
    expect(rootSessionCreate).not.toHaveBeenCalled();
  });
});
