import { UnauthorizedException } from "@nestjs/common";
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
import { PasswordPolicyService } from "../security/password-policy/password-policy.service";
import { CanonicalAuthService } from "./canonical-auth.service";

describe("CanonicalAuthService password login", () => {
  const user: {
    id: string;
    username: string;
    email: string;
    password: null;
    passwordCredential: { passwordHash: string };
    isVerified: boolean;
    accountStatus: UserAccountStatus;
  } = {
    id: "00000000-0000-4000-8000-000000000031",
    username: "canonical_user",
    email: "canonical@example.test",
    password: null,
    passwordCredential: { passwordHash: "" },
    isVerified: true,
    accountStatus: UserAccountStatus.ACTIVE,
  };

  async function createService(
    overrides: {
      user?: Partial<typeof user> | null;
      jwtSecret?: string;
    } = {},
  ) {
    const passwordHash =
      "$2a$04$JXLKo9asKjR2mVzUiGQRbOzDaJZvwBIre5NmARZUTQKC1N7lt1IJO";
    const identitySession = {
      create: jest.fn(
        (args: {
          data: {
            id: string;
            userId: string;
            sessionHash: string;
            expiresAt: Date;
          };
          select: { id: true };
        }) => Promise.resolve({ id: args.data.id }),
      ),
    };
    const transaction = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ id: user.id }])
        .mockResolvedValue([{ restricted: false }]),
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          accountStatus: UserAccountStatus.ACTIVE,
          isVerified: true,
        }),
      },
      identitySession,
    };
    const safetyPrisma = {
      $transaction: jest.fn(
        (callback: (tx: typeof transaction) => Promise<unknown>) =>
          callback(transaction),
      ),
    };
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ restricted: false }]),
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue(
          overrides.user === null
            ? null
            : {
                ...user,
                ...overrides.user,
                passwordCredential: {
                  passwordHash,
                  ...overrides.user?.passwordCredential,
                },
              },
        ),
      },
    };
    const jwt = { sign: jest.fn().mockReturnValue("signed-access-token") };
    const config = {
      get: jest.fn((key: string) =>
        key === "JWT_SECRET"
          ? (overrides.jwtSecret ?? "test-signing-secret")
          : undefined,
      ),
    };
    const module = await Test.createTestingModule({
      providers: [
        CanonicalAuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuthSafetyPrismaService, useValue: safetyPrisma },
        { provide: JwtService, useValue: jwt },
        { provide: ConfigService, useValue: config },
        { provide: PasswordPolicyService, useValue: {} },
        { provide: EmailService, useValue: {} },
        { provide: RedisService, useValue: {} },
      ],
    }).compile();
    return {
      service: module.get(CanonicalAuthService),
      prisma,
      safetyPrisma,
      transaction,
      jwt,
    };
  }

  it("normalizes email and creates a canonical session for a verified active user", async () => {
    const { service, prisma, safetyPrisma, transaction, jwt } =
      await createService();

    const result = await service.login({
      email: "  CANONICAL@example.test ",
      password: "Correct horse battery staple!",
    });

    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: "canonical@example.test" } }),
    );
    expect(safetyPrisma.$transaction).toHaveBeenCalledTimes(1);
    const session = transaction.identitySession.create.mock.calls[0]?.[0];
    expect(session?.data.userId).toBe(user.id);
    expect(session?.data.sessionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(jwt.sign).toHaveBeenCalledWith(
      expect.objectContaining({ sub: user.id, typ: "canonical-access" }),
      expect.objectContaining({
        algorithm: "HS256",
        issuer: "r3-canonical-identity",
      }),
    );
    expect(result).toMatchObject({
      access_token: "signed-access-token",
      expires_in: 900,
      user: { subject: user.id, email: user.email, emailVerified: true },
    });
    expect(result.user).not.toHaveProperty("password");
  });

  it("uses the same credential error for an unknown email and a wrong password", async () => {
    const missing = await createService({ user: null });
    await expect(
      missing.service.login({
        email: "canonical@example.test",
        password: "wrong",
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const existing = await createService();
    await expect(
      existing.service.login({
        email: "canonical@example.test",
        password: "wrong",
      }),
    ).rejects.toThrow("Invalid credentials");
    expect(existing.transaction.identitySession.create).not.toHaveBeenCalled();
  });

  it("refuses to persist a session if the safety writer sees a deletion tombstone", async () => {
    const { service, transaction } = await createService();
    transaction.accountDeletionTombstone.findUnique.mockResolvedValue({
      authSubject: user.id,
    });

    await expect(
      service.login({
        email: "canonical@example.test",
        password: "Correct horse battery staple!",
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(transaction.identitySession.create).not.toHaveBeenCalled();
  });

  it.each([
    ["suspended", { accountStatus: UserAccountStatus.SUSPENDED }],
    ["unverified", { isVerified: false }],
  ])(
    "rejects a correct password when the account is %s",
    async (_label, override) => {
      const { service, transaction } = await createService({ user: override });

      await expect(
        service.login({
          email: "canonical@example.test",
          password: "Correct horse battery staple!",
        }),
      ).rejects.toThrow("Invalid credentials");
      expect(transaction.identitySession.create).not.toHaveBeenCalled();
    },
  );
});
