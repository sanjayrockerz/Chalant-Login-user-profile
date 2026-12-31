import { accountInputs } from "../security/password-policy/account-inputs";
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import { JwtService } from "@nestjs/jwt";
import { Prisma, UserAccountStatus } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "crypto";
import { verify as verifyArgon2 } from "@node-rs/argon2";
import { compare as compareBcrypt } from "bcryptjs";
import {
  AuthSafetyPrismaService,
  PrismaService,
} from "../../prisma/prisma.module";
import { ConfigService } from "../config/config.service";
import { EmailService } from "../email/email.service";
import { RedisService } from "../redis/redis.service";
import { SafetyOrderingService } from "../safety-ordering/safety-ordering.service";
import { PasswordPolicyService } from "../security/password-policy/password-policy.service";
import { toCanonicalUserId } from "../identity/identity.types";
import { CanonicalPrincipal } from "../identity/identity.types";
import {
  AuthenticatedResponse,
  AuthenticatedSessionContext,
  PasswordLoginInput,
  RegisterPasswordInput,
  SessionTokens,
} from "./canonical-auth.types";
import {
  persistAccountStatusChangedEvent,
  persistSessionRevokedEvent,
} from "./auth-lifecycle-event";

import { enabled, localAuthReads } from "./lifecycle-transport";
import { localWorkload } from "./auth-workload";

type PrincipalRow = {
  id: string;
  email: string;
  isVerified: boolean;
  accountStatus: UserAccountStatus;
};

const ACCESS_TOKEN_TYPE = "canonical-access";
const ISSUER = "r3-canonical-identity";
const AUDIENCE = "r3-api";
const CHAT_ACCESS_TOKEN_TYPE = "chat-access";
const CHAT_AUDIENCE = "chat-backend";
const CHAT_ACCESS_TTL_SECONDS = 300;
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACCESS_TTL_SECONDS = 15 * 60;
const verifyArgon2Hash = verifyArgon2 as unknown as (
  hash: string,
  password: string,
) => Promise<boolean>;
const compareBcryptHash = compareBcrypt as unknown as (
  password: string,
  hash: string,
) => Promise<boolean>;

function hashRefreshToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isUniqueError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

@Injectable()
export class CanonicalAuthService {
  private readonly logger = new Logger(CanonicalAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly passwordPolicy: PasswordPolicyService,
    private readonly email: EmailService,
    private readonly redis: RedisService,
    @Optional() private readonly safetyOrdering?: SafetyOrderingService,
    @Optional() private readonly safetyPrisma?: AuthSafetyPrismaService,
  ) {}

  async getAccountStatusForChat(authUserId: string): Promise<{
    authUserId: string;
    accountStatus: UserAccountStatus;
    version: number;
  }> {
    await this.assertSubjectNotDeletionRestricted(authUserId);
    const user = await this.prisma.user.findUnique({
      where: { id: authUserId },
      select: { id: true, accountStatus: true, accountStatusVersion: true },
    });
    if (!user) throw new NotFoundException("Account not found");
    return {
      authUserId: user.id,
      accountStatus: user.accountStatus,
      version: user.accountStatusVersion,
    };
  }

  async changeAccountStatus(input: {
    operationId: string;
    targetId: string;
    actorId: string;
    accountStatus: UserAccountStatus;
    clear?: "SUSPENDED" | "DISABLED";
  }): Promise<{
    authUserId: string;
    accountStatus: UserAccountStatus;
    version: number;
    changed: boolean;
  }> {
    if (!Object.values(UserAccountStatus).includes(input.accountStatus)) {
      throw new BadRequestException("Unsupported account status");
    }

    if (!this.safetyOrdering) {
      throw new ServiceUnavailableException(
        "Account lifecycle ordering is unavailable",
      );
    }
    const commandHash = createHash("sha256")
      .update(
        JSON.stringify([
          "auth-account-status-v1",
          input.operationId,
          input.targetId.toLowerCase(),
          input.actorId.toLowerCase(),
          input.accountStatus,
          ...(input.clear ? [input.clear] : []),
        ]),
      )
      .digest("hex");

    return this.safetyOrdering.runAccountMutation({
      operationId: input.operationId,
      subjectId: input.targetId,
      commandHash,
      commit: async (transaction) => {
        const current = await transaction.user.findUnique({
          where: { id: input.targetId },
          select: { id: true, accountStatus: true, accountStatusVersion: true },
        });
        if (!current) throw new NotFoundException("Account not found");
        let effective = input.accountStatus;
        let remove = false;
        if (input.clear || (enabled() && effective === "ACTIVE")) {
          const [account] = await transaction.$queryRaw<
            Array<{ suspended: boolean; disabled: boolean }>
          >`
            SELECT (event->>'suspended')::boolean suspended,(event->>'disabled')::boolean disabled
              FROM public.auth_lifecycle_current WHERE subject=${current.id}::uuid`;
          if (!account)
            throw new ServiceUnavailableException(
              "Missing restriction history",
            );
          // With both restrictions, a legacy ACTIVE command cannot identify
          // which authority to release. Record a safe no-op in the SOC receipt.
          if (!input.clear && account.suspended && account.disabled)
            effective = current.accountStatus;
          if (input.clear) {
            remove =
              input.clear === "DISABLED" ? account.disabled : account.suspended;
            effective = !remove
              ? current.accountStatus
              : input.clear === "SUSPENDED" && account.disabled
                ? UserAccountStatus.DISABLED
                : input.clear === "DISABLED" && account.suspended
                  ? UserAccountStatus.SUSPENDED
                  : UserAccountStatus.ACTIVE;
            if (remove)
              await transaction.$executeRaw`SELECT set_config('app.lifecycle_clear',${input.clear},true)`;
          }
        }
        if (!remove && current.accountStatus === effective) {
          return {
            authUserId: current.id,
            accountStatus: current.accountStatus,
            version: current.accountStatusVersion,
            changed: false,
          };
        }

        const version = current.accountStatusVersion + 1;
        const changed = await transaction.user.updateMany({
          where: {
            id: current.id,
            accountStatusVersion: current.accountStatusVersion,
          },
          data: {
            accountStatus: effective,
            accountStatusVersion: { increment: 1 },
          },
        });
        if (changed.count !== 1) {
          throw new ConflictException("Account status changed concurrently");
        }

        await transaction.accountStatusAudit.create({
          data: {
            targetUserId: current.id,
            actorUserId: input.actorId,
            fromStatus: current.accountStatus,
            toStatus: effective,
            version,
          },
        });
        await transaction.outboxEvent.create({
          data: {
            eventType: "chat.account.lifecycle.v1",
            aggregateId: current.id,
            payload: {
              authUserId: current.id,
              accountStatus: effective,
              version,
            },
          },
        });
        await persistAccountStatusChangedEvent(
          transaction,
          current.id,
          effective,
          version,
          new Date(),
        );

        return {
          authUserId: current.id,
          accountStatus: effective,
          version,
          changed: true,
        };
      },
    });
  }

  async register(
    input: RegisterPasswordInput,
  ): Promise<{ status: string; user: CanonicalPrincipal }> {
    const email = this.requireEmail(input.email);
    const password = this.requireText(input.password, "password");
    const policy = await this.passwordPolicy.evaluate(password, {
      userInputs: accountInputs(email, input.username),
      skipHIBP: true,
    });
    if (!policy.compliant || !policy.hash) {
      throw new BadRequestException({
        error: "password_policy_violation",
        violations: policy.violations,
      });
    }
    const passwordHash = policy.hash;

    try {
      const writer = this.safetyPrisma;
      if (!writer)
        throw new ServiceUnavailableException(
          "Auth safety database writer is unavailable",
        );
      const user = await writer.$transaction(async (transaction) => {
        const created = await transaction.user.create({
          data: {
            email,
            password: passwordHash,
            passwordCredential: { create: { passwordHash } },
          },
          select: this.userSelect,
        });
        await transaction.outboxEvent.create({
          data: {
            eventType: "chat.profile.provision.v1",
            aggregateId: created.id,
            payload: { authUserId: created.id },
          },
        });
        return created;
      });
      const verificationToken = randomBytes(32).toString("base64url");
      await this.redis.set(
        this.emailVerificationKey(verificationToken),
        user.id,
        this.config.get("EMAIL_VERIFICATION_TOKEN_TTL_SECONDS"),
      );
      if (enabled()) {
        await this.redis
          .getClient()
          .set(
            "auth:local:verification:" + user.id,
            verificationToken,
            "EX",
            this.config.get("EMAIL_VERIFICATION_TOKEN_TTL_SECONDS"),
          );
      } else if (this.config.get("EMAIL_DELIVERY_ENABLED")) {
        await this.email.sendVerificationEmail(email, verificationToken);
      }

      return {
        status: "verification_required",
        user: this.toPrincipal(user),
      };
    } catch (error: unknown) {
      if (isUniqueError(error))
        throw new ConflictException("Account identity already exists");
      throw error;
    }
  }

  /** Verify the primary factor without issuing ordinary credentials or
   * changing lifecycle state. Provider-only accounts have no approved local factor. */
  async verifyManagementCredentials(email: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: this.requireEmail(email) },
      select: {
        id: true,
        email: true,
        isVerified: true,
        passwordCredential: { select: { passwordHash: true } },
      },
    });
    const stored = user?.passwordCredential?.passwordHash;
    // Missing accounts still incur a bcrypt cost-12 verification.
    const verified = await this.verifyPassword(
      password.trim(),
      stored ?? "$2a$12$JXLKo9asKjR2mVzUiGQRbOzDaJZvwBIre5NmARZUTQKC1N7lt1IJO",
    );
    if (!stored || !user?.isVerified || !verified)
      throw new UnauthorizedException("Invalid credentials");
    return {
      subject: user.id,
      credential: createHash("sha256")
        .update(user.email + ":" + stored)
        .digest("hex"),
    };
  }

  async login(input: PasswordLoginInput): Promise<AuthenticatedResponse> {
    const email = this.requireEmail(input.email);
    const password = this.requireText(input.password, "password");
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        ...this.userSelect,
        password: true,
        passwordCredential: { select: { passwordHash: true } },
      },
    });
    if (
      !user ||
      !(await this.verifyPassword(
        password,
        user.passwordCredential?.passwordHash ?? user.password,
      ))
    ) {
      throw new UnauthorizedException("Invalid credentials");
    }
    await this.assertSubjectNotDeletionRestricted(user.id);
    if (user.accountStatus !== UserAccountStatus.ACTIVE) {
      throw new UnauthorizedException("Invalid credentials");
    }
    if (!user.isVerified) {
      throw new UnauthorizedException("Invalid credentials");
    }

    const principal = this.toPrincipal(user);
    localWorkload("ACCOUNT_LOGIN");
    const tokens = await this.issueSession(
      principal,
      user.passwordCredential?.passwordHash ?? user.password,
    );
    return { ...tokens, user: principal };
  }

  async verifyEmail(token: string) {
    const raw = this.requireText(token, "token");
    const key = this.emailVerificationKey(raw);
    const userId = await this.redis.get<string>(key);
    if (!userId)
      throw new UnauthorizedException("Invalid email verification token");

    const subject = toCanonicalUserId(userId);
    const user = await this.runAccountSafetyMutation(
      subject,
      "email-verification",
      createHash("sha256").update(raw).digest("hex"),
      async (transaction) => {
        const current = await transaction.user.findUnique({
          where: { id: subject },
          select: { id: true, isVerified: true },
        });
        if (!current) throw new NotFoundException("Account not found");
        if (!current.isVerified) {
          await transaction.user.update({
            where: { id: subject },
            data: { isVerified: true },
          });
        }
        return transaction.user.findUniqueOrThrow({
          where: { id: subject },
          select: this.userSelect,
        });
      },
    );
    await this.redis.del(key);
    return { status: "verified", user: this.toPrincipal(user) };
  }

  async refresh(refreshToken: string): Promise<AuthenticatedResponse> {
    const raw = this.requireText(refreshToken, "refreshToken");
    const tokenHash = hashRefreshToken(raw);
    const now = new Date();
    const session = await this.prisma.identitySession.findUnique({
      where: { sessionHash: tokenHash },
      select: { id: true, userId: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= now) {
      throw new UnauthorizedException("Invalid refresh token");
    }

    // Keep the Auth session identity stable while rotating its refresh secret.
    // The stable ID is the owner-approved durable-search binding; access-token
    // expiry and refresh-token rotation do not create a substitute session.
    const successor = this.prepareSession(session.userId, session.id);
    const rotated = await this.runAccountSafetyMutation(
      session.userId,
      "refresh-session",
      `${session.id}:${tokenHash}`,
      async (transaction) => {
        const [eligible] = await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT subject::text AS id FROM public.auth_lifecycle_current
          WHERE subject=${session.userId}::uuid AND eligible`;
        if (!eligible) return null;
        const consumed = await transaction.identitySession.updateMany({
          where: {
            id: session.id,
            userId: session.userId,
            sessionHash: tokenHash,
            revokedAt: null,
            expiresAt: { gt: new Date() },
          },
          data: {
            sessionHash: successor.session.sessionHash,
            expiresAt: successor.session.expiresAt,
          },
        });
        if (consumed.count !== 1) return null;
        const user = await transaction.user.findUnique({
          where: { id: session.userId },
          select: this.userSelect,
        });
        if (
          !user ||
          user.accountStatus !== UserAccountStatus.ACTIVE ||
          !user.isVerified
        ) {
          throw new UnauthorizedException(
            "Account is not eligible for authentication",
          );
        }
        return { user, successorHash: successor.session.sessionHash };
      },
    );
    // Two requests can both observe the old refresh secret. The losing
    // caller can replay the winning SOC receipt but never its raw successor.
    if (!rotated || rotated.successorHash !== successor.session.sessionHash)
      throw new UnauthorizedException("Invalid refresh token");
    const principal = this.toPrincipal(rotated.user);
    return { ...successor.tokens, user: principal };
  }

  async logout(refreshToken: string): Promise<void> {
    const raw = this.requireText(refreshToken, "refreshToken");
    const now = new Date();
    const sessionHash = hashRefreshToken(raw);
    const session = await this.prisma.identitySession.findUnique({
      where: { sessionHash },
      select: { id: true, userId: true },
    });
    if (!session) return;
    await this.runAccountSafetyMutation(
      session.userId,
      "logout-session",
      `${session.id}:${sessionHash}`,
      async (transaction) => {
        const revoked = await transaction.identitySession.updateMany({
          where: {
            id: session.id,
            userId: session.userId,
            sessionHash,
            revokedAt: null,
          },
          data: { revokedAt: now },
        });
        if (revoked.count === 1) {
          await persistSessionRevokedEvent(
            transaction,
            session.userId,
            session.id,
            now,
          );
        }
        return undefined;
      },
    );
  }

  async authenticateAccessToken(token: string): Promise<CanonicalPrincipal> {
    return (await this.authenticateAccessTokenContext(token)).principal;
  }

  async authenticateAccessTokenContext(
    token: string,
    operation?: "INDEPENDENT_AUTH_CHECK",
  ): Promise<AuthenticatedSessionContext> {
    let payload: {
      sub?: string;
      sid?: string;
      typ?: string;
      exp?: number;
    };
    try {
      payload = this.jwt.verify<{
        sub?: string;
        sid?: string;
        typ?: string;
        exp?: number;
      }>(token, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ["HS256"],
      });
    } catch {
      throw new UnauthorizedException("Invalid access token");
    }

    if (
      payload.typ !== ACCESS_TOKEN_TYPE ||
      !payload.sub ||
      !payload.sid ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= Math.floor(Date.now() / 1000)
    ) {
      throw new UnauthorizedException("Invalid access token");
    }

    let subject: string;
    try {
      subject = toCanonicalUserId(payload.sub);
    } catch {
      throw new UnauthorizedException("Invalid access token");
    }

    try {
      // Observe session and account together on the Auth primary. Keep the
      // independent tombstone and closing live-session/lifecycle checks below.
      const rows = await this.prisma.$queryRaw<
        Array<PrincipalRow & { sessionId: string; expiresAt: Date }>
      >`
        SELECT u.id, u.email, u."isVerified", u."accountStatus",
               s.id AS "sessionId", s.expires_at AS "expiresAt"
        FROM public.identity_sessions AS s
        JOIN public."User" AS u ON u.id = s.user_id
        WHERE s.id = ${payload.sid}::uuid AND s.user_id = ${subject}::uuid
          AND s.revoked_at IS NULL
      `;
      const user = rows[0];
      if (
        rows.length !== 1 ||
        user.id !== subject ||
        user.sessionId !== payload.sid ||
        !(user.expiresAt > new Date())
      ) {
        throw new UnauthorizedException("Invalid access token");
      }
      if (
        user.isVerified !== true ||
        user.accountStatus !== UserAccountStatus.ACTIVE
      )
        throw new UnauthorizedException("Account is not active");
      if (operation === "INDEPENDENT_AUTH_CHECK") localWorkload(operation);
      await this.assertSubjectNotDeletionRestricted(subject, payload.sid);
      if (payload.exp <= Math.floor(Date.now() / 1000))
        throw new UnauthorizedException("Invalid access token");
      return {
        principal: this.toPrincipal(user),
        sessionId: payload.sid,
        accessTokenExpiresAt: payload.exp,
      };
    } catch (error: unknown) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      throw new ServiceUnavailableException(
        "Canonical authentication authority is unavailable",
      );
    }
  }

  // One statement checks exactly the supplied references, without refreshing a session.
  async activitySessions(
    subject: string,
    revision: number,
    sessions: string[],
  ) {
    const rows = await this.prisma.$queryRaw<{ id: string; active: boolean }[]>`
      SELECT candidate.id::text AS id, EXISTS (
        SELECT FROM public.identity_sessions i
        WHERE i.id=candidate.id AND i.user_id=c.subject AND i.revoked_at IS NULL
          AND i.expires_at>(clock_timestamp() AT TIME ZONE 'UTC')
      ) AS active
      FROM public.auth_lifecycle_current c CROSS JOIN unnest(${sessions}::uuid[]) WITH ORDINALITY candidate(id,ord)
      WHERE c.subject=${subject}::uuid AND c.revision=${revision}::bigint AND c.eligible
      ORDER BY candidate.ord`;
    if (
      rows.length !== sessions.length ||
      rows.some((row, i) => row.id !== sessions[i])
    )
      throw new UnauthorizedException();
    return rows.map((row) => row.active);
  }

  /** Issues an Auth-signed credential scoped only to the anonymous Chat API. */
  async issueChatAccessToken(
    userId: string,
    sessionId: string,
  ): Promise<{ access_token: string; expires_in: number }> {
    const subject = toCanonicalUserId(userId);
    const session = await this.prisma.identitySession.findUnique({
      where: { id: sessionId },
      select: { userId: true, expiresAt: true, revokedAt: true },
    });
    const now = Math.floor(Date.now() / 1000);
    const expiresIn = Math.min(
      CHAT_ACCESS_TTL_SECONDS,
      Math.floor(session ? session.expiresAt.getTime() / 1000 - now : 0),
    );
    if (
      !session ||
      session.userId !== subject ||
      session.revokedAt ||
      expiresIn <= 0
    ) {
      throw new UnauthorizedException("Canonical session is not active");
    }
    // getPrincipal rechecks the Auth-owned account and verification status.
    await this.getPrincipal(subject, sessionId);
    const secret = this.config.get("JWT_SECRET");
    if (!secret) {
      throw new ServiceUnavailableException(
        "Chat token signing is unavailable",
      );
    }
    const accessToken = this.jwt.sign(
      {
        sub: subject,
        sid: sessionId,
        typ: CHAT_ACCESS_TOKEN_TYPE,
        jti: randomUUID(),
      },
      {
        expiresIn,
        issuer: ISSUER,
        audience: CHAT_AUDIENCE,
        algorithm: "HS256",
        secret,
      },
    );
    return { access_token: accessToken, expires_in: expiresIn };
  }

  /** Auth-only verification for Chat-scoped tokens received through v2 introspection. */
  async authenticateChatAccessTokenContext(token: string): Promise<
    AuthenticatedSessionContext & {
      tokenId: string;
      accessTokenIssuedAt: number;
    }
  > {
    let payload: {
      sub?: string;
      sid?: string;
      typ?: string;
      jti?: string;
      iat?: number;
      exp?: number;
    };
    try {
      payload = this.jwt.verify(token, {
        issuer: ISSUER,
        audience: CHAT_AUDIENCE,
        algorithms: ["HS256"],
      });
    } catch {
      throw new UnauthorizedException("Invalid Chat access token");
    }
    if (
      payload.typ !== CHAT_ACCESS_TOKEN_TYPE ||
      !payload.sub ||
      !payload.sid ||
      typeof payload.jti !== "string" ||
      !payload.jti ||
      typeof payload.iat !== "number" ||
      !Number.isSafeInteger(payload.iat) ||
      payload.iat > Math.floor(Date.now() / 1000) ||
      typeof payload.exp !== "number" ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= Math.floor(Date.now() / 1000)
    ) {
      throw new UnauthorizedException("Invalid Chat access token");
    }
    let subject: string;
    try {
      subject = toCanonicalUserId(payload.sub);
    } catch {
      throw new UnauthorizedException("Invalid Chat access token");
    }
    try {
      const session = await this.prisma.identitySession.findUnique({
        where: { id: payload.sid },
        select: { userId: true, expiresAt: true, revokedAt: true },
      });
      if (
        !session ||
        session.userId !== subject ||
        session.revokedAt ||
        session.expiresAt <= new Date()
      ) {
        throw new UnauthorizedException("Invalid Chat access token");
      }
      const principal = await this.getPrincipal(subject, payload.sid);
      return {
        principal,
        sessionId: payload.sid,
        tokenId: payload.jti,
        accessTokenIssuedAt: payload.iat,
        accessTokenExpiresAt: payload.exp,
      };
    } catch (error: unknown) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      throw new ServiceUnavailableException(
        "Canonical authentication authority is unavailable",
      );
    }
  }

  async requireRecentSession(userId: string, sessionId: string): Promise<void> {
    const session = await this.prisma.identitySession.findUnique({
      where: { id: sessionId },
      select: {
        userId: true,
        reauthenticatedAt: true,
        expiresAt: true,
        revokedAt: true,
        user: { select: { accountStatus: true } },
      },
    });
    const recentWindowMs = 15 * 60 * 1000;
    if (
      !session ||
      session.userId !== toCanonicalUserId(userId) ||
      session.user.accountStatus !== UserAccountStatus.ACTIVE ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      !session.reauthenticatedAt ||
      Date.now() - session.reauthenticatedAt.getTime() > recentWindowMs
    ) {
      throw new UnauthorizedException("Recent authentication is required");
    }
  }

  async listSessions(userId: string) {
    return this.prisma.identitySession.findMany({
      where: {
        userId: toCanonicalUserId(userId),
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true, createdAt: true, expiresAt: true },
    });
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const subject = toCanonicalUserId(userId);
    const now = new Date();
    await this.runAccountSafetyMutation(
      subject,
      "revoke-session",
      sessionId,
      async (transaction) => {
        const revoked = await transaction.identitySession.updateMany({
          where: { id: sessionId, userId: subject, revokedAt: null },
          data: { revokedAt: now },
        });
        if (revoked.count === 1) {
          await persistSessionRevokedEvent(
            transaction,
            subject,
            sessionId,
            now,
          );
        }
        return undefined;
      },
    );
  }

  async revokeAllSessions(userId: string): Promise<void> {
    const canonicalUserId = toCanonicalUserId(userId);
    const activeSessions = await this.prisma.identitySession.findMany({
      where: { userId: canonicalUserId, revokedAt: null },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    const snapshotKey = activeSessions.map(({ id }) => id).join(",") || "none";
    await this.runAccountSafetyMutation(
      canonicalUserId,
      "revoke-all-sessions",
      snapshotKey,
      async (transaction) => {
        await transaction.$queryRaw(
          Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${canonicalUserId}::uuid FOR UPDATE`,
        );
        await transaction.$queryRaw(
          Prisma.sql`SELECT "id" FROM "identity_sessions" WHERE "user_id" = ${canonicalUserId}::uuid AND "revoked_at" IS NULL FOR UPDATE`,
        );
        const sessions = await transaction.identitySession.findMany({
          where: { userId: canonicalUserId, revokedAt: null },
          select: { id: true },
        });
        if (sessions.length === 0) return;
        const now = new Date();
        const revoked = await transaction.identitySession.updateMany({
          where: {
            userId: canonicalUserId,
            revokedAt: null,
            id: { in: sessions.map((session) => session.id) },
          },
          data: { revokedAt: now },
        });
        if (revoked.count !== sessions.length) {
          throw new ConflictException("Sessions changed concurrently");
        }
        for (const session of sessions) {
          await persistSessionRevokedEvent(
            transaction,
            canonicalUserId,
            session.id,
            now,
          );
        }
        return undefined;
      },
    );
  }

  async securityMethods(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: toCanonicalUserId(userId) },
      select: {
        passwordCredential: { select: { userId: true } },
        identityLinks: { select: { provider: true } },
      },
    });
    if (!user) throw new UnauthorizedException("Account is not active");
    return {
      password: Boolean(user.passwordCredential),
      providers: user.identityLinks.map((identity) => identity.provider),
    };
  }

  async unlinkProvider(
    userId: string,
    provider: "GOOGLE" | "APPLE",
  ): Promise<void> {
    const id = toCanonicalUserId(userId);
    const identity = await this.prisma.userIdentity.findFirst({
      where: { userId: id, provider },
      select: { id: true },
    });
    if (!identity) throw new ConflictException("Provider is not linked");

    await this.runAccountSafetyMutation(
      id,
      "unlink-provider-credential",
      `${provider}:${identity.id}`,
      async (transaction) => {
        const user = await transaction.user.findUnique({
          where: { id },
          select: {
            passwordCredential: { select: { userId: true } },
            identityLinks: { select: { id: true, provider: true } },
          },
        });
        if (!user) throw new UnauthorizedException("Account is not active");
        const usableMethods =
          Number(Boolean(user.passwordCredential)) + user.identityLinks.length;
        if (usableMethods <= 1) {
          throw new ConflictException(
            "At least one usable sign-in method is required",
          );
        }
        const removed = await transaction.userIdentity.deleteMany({
          where: { id: identity.id, userId: id, provider },
        });
        if (removed.count !== 1) {
          throw new ConflictException(
            "Provider credential changed concurrently",
          );
        }
        return { removed: true, provider, identityId: identity.id };
      },
    );
  }

  async setPasswordForAuthenticatedUser(
    userId: string,
    password: string,
  ): Promise<void> {
    const id = toCanonicalUserId(userId);
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        email: true,
        passwordCredential: { select: { userId: true } },
      },
    });
    if (!user) throw new UnauthorizedException("Account is not active");
    if (user.passwordCredential)
      throw new ConflictException("Password is already configured");
    const policy = await this.passwordPolicy.evaluate(
      this.requireText(password, "password"),
      {
        userInputs: accountInputs(user.email),
        skipHIBP: true,
      },
    );
    if (!policy.compliant || !policy.hash) {
      throw new BadRequestException({
        error: "password_policy_violation",
        violations: policy.violations,
      });
    }
    await this.runAccountSafetyMutation(
      id,
      "password-credential-addition",
      createHash("sha256").update(policy.hash).digest("hex"),
      async (transaction) => {
        const current = await transaction.user.findUnique({
          where: { id },
          select: { passwordCredential: { select: { userId: true } } },
        });
        if (current?.passwordCredential)
          throw new ConflictException("Password is already configured");
        await transaction.user.update({
          where: { id },
          data: { password: policy.hash },
        });
        await transaction.passwordCredential.create({
          data: { userId: id, passwordHash: policy.hash },
        });
      },
    );
  }

  async getPrincipal(
    userId: string,
    sessionId?: string,
  ): Promise<CanonicalPrincipal> {
    const user = await this.prisma.user.findUnique({
      where: { id: toCanonicalUserId(userId) },
      select: this.userSelect,
    });
    if (
      !user ||
      !user.isVerified ||
      user.accountStatus !== UserAccountStatus.ACTIVE
    )
      throw new UnauthorizedException("Account is not active");
    await this.assertSubjectNotDeletionRestricted(userId, sessionId);
    return this.toPrincipal(user);
  }

  async issueSession(
    principal: CanonicalPrincipal,
    verifiedPasswordHash?: string,
  ): Promise<SessionTokens> {
    const prepared = this.prepareSession(principal.subject);
    const writer = this.safetyPrisma;
    if (!writer)
      throw new ServiceUnavailableException(
        "Auth safety database writer is unavailable",
      );
    await writer.$transaction(async (transaction) => {
      await transaction.$queryRaw(
        Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${principal.subject}::uuid FOR UPDATE`,
      );
      const user = await transaction.user.findUnique({
        where: { id: principal.subject },
        select: { accountStatus: true, isVerified: true },
      });
      if (
        !user ||
        user.accountStatus !== UserAccountStatus.ACTIVE ||
        !user.isVerified
      ) {
        throw new UnauthorizedException(
          "Account is not eligible for authentication",
        );
      }
      const deletionPending = await transaction.$queryRaw<
        Array<{ restricted: boolean }>
      >`
        SELECT NOT EXISTS (SELECT 1 FROM public.auth_lifecycle_current WHERE subject=${principal.subject}::uuid AND eligible)
          OR EXISTS (
          SELECT 1 FROM public."User" u LEFT JOIN password_credentials p ON p.user_id=u.id
            WHERE u.id=${principal.subject}::uuid AND ${verifiedPasswordHash ?? null}::text IS NOT NULL
              AND coalesce(p.password_hash,u.password) IS DISTINCT FROM ${verifiedPasswordHash ?? null}::text
        ) AS restricted
      `;
      const tombstone = await transaction.accountDeletionTombstone.findUnique({
        where: { authSubject: principal.subject },
        select: { authSubject: true },
      });
      if (deletionPending[0]?.restricted !== false || tombstone) {
        throw new UnauthorizedException("Invalid credentials");
      }
      await transaction.identitySession.create({
        data: prepared.session,
        select: { id: true },
      });
    });
    return prepared.tokens;
  }

  private prepareSession(
    subject: string,
    stableSessionId?: string,
  ): {
    session: {
      id: string;
      userId: string;
      sessionHash: string;
      reauthenticatedAt: Date;
      expiresAt: Date;
    };
    tokens: SessionTokens;
  } {
    const refreshToken = randomBytes(48).toString("base64url");
    const sessionId = stableSessionId ?? randomUUID();
    const secret = this.config.get("JWT_SECRET");
    if (!secret)
      throw new ServiceUnavailableException(
        "Canonical session signing is unavailable",
      );
    const testTtl = Number(process.env.AUTH_CANONICAL_ACCESS_TTL_SECONDS);
    const accessTokenTtlSeconds =
      process.env.NODE_ENV === "test" &&
      Number.isInteger(testTtl) &&
      testTtl >= 1 &&
      testTtl <= ACCESS_TTL_SECONDS
        ? testTtl
        : ACCESS_TTL_SECONDS;
    const accessToken = this.jwt.sign(
      { sub: subject, sid: sessionId, typ: ACCESS_TOKEN_TYPE },
      {
        expiresIn: accessTokenTtlSeconds,
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithm: "HS256",
        secret,
      },
    );
    return {
      session: {
        id: sessionId,
        userId: subject,
        sessionHash: hashRefreshToken(refreshToken),
        reauthenticatedAt: new Date(),
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      },
      tokens: {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: ACCESS_TTL_SECONDS,
      },
    };
  }

  private async verifyPassword(
    password: string,
    storedHash: string | null,
  ): Promise<boolean> {
    if (!storedHash) return false;
    try {
      if (/^\$2[aby]\$/.test(storedHash))
        return await compareBcryptHash(password, storedHash);
      if (storedHash.startsWith("$argon2"))
        return await verifyArgon2Hash(storedHash, password);
      return false;
    } catch {
      this.logger.warn(
        "Password verification failed without revealing credential details",
      );
      return false;
    }
  }

  private emailVerificationKey(token: string): string {
    return `canonical:email-verification:${createHash("sha256")
      .update(token)
      .digest("hex")}`;
  }

  private readonly userSelect = {
    id: true,
    email: true,
    isVerified: true,
    accountStatus: true,
  } as const;

  private toPrincipal(user: PrincipalRow): CanonicalPrincipal {
    return {
      subject: toCanonicalUserId(user.id),
      email: user.email,
      emailVerified: user.isVerified,
      accountStatus: user.accountStatus,
    };
  }

  private async runAccountSafetyMutation<T>(
    subjectId: string,
    mutationKind: string,
    mutationKey: string,
    commit: (transaction: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (!this.safetyOrdering) {
      throw new ServiceUnavailableException(
        "Auth account safety ordering is unavailable",
      );
    }
    const digest = createHash("sha256")
      .update(
        `auth-account-safety-operation-v1:${mutationKind}:${subjectId.toLowerCase()}:${mutationKey}`,
      )
      .digest("hex");
    const operationId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const commandHash = createHash("sha256")
      .update(
        JSON.stringify([
          "auth-account-safety-mutation-v1",
          mutationKind,
          subjectId.toLowerCase(),
          mutationKey,
        ]),
      )
      .digest("hex");
    if (
      (mutationKind === "revoke-session" && isUUID(mutationKey)) ||
      mutationKind === "revoke-all-sessions" ||
      mutationKind === "logout-session"
    )
      localWorkload("SESSION_REVOCATION");
    return this.safetyOrdering.runAccountMutation({
      operationId,
      subjectId: toCanonicalUserId(subjectId),
      commandHash,
      commit,
    });
  }

  private async assertSubjectNotDeletionRestricted(
    subjectId: string,
    sessionId?: string,
  ): Promise<void> {
    const subject = toCanonicalUserId(subjectId);
    const tombstone = await this.prisma.accountDeletionTombstone.findUnique({
      where: { authSubject: subject },
      select: { authSubject: true },
    });
    if (tombstone) throw new UnauthorizedException("Invalid credentials");
    // Only canonical session references can use the indexed UUID lookup.
    // Keep the original semantics for optional and noncanonical inputs.
    // Active event and eligibility already use the same closing snapshot.
    const compact =
      typeof sessionId === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sessionId) &&
      localAuthReads();
    const pending = compact
      ? await this.prisma.$queryRaw<Array<{ restricted: boolean }>>`
          SELECT NOT EXISTS (
            SELECT 1 FROM public.auth_lifecycle_current c
            JOIN public.identity_sessions i ON i.user_id=c.subject
            WHERE c.subject=${subject}::uuid AND c.event->>'state'='ACTIVE'
              AND c.eligible AND i.id=${sessionId}::uuid
              AND i.revoked_at IS NULL AND i.expires_at>(clock_timestamp() AT TIME ZONE 'UTC')
          ) OR EXISTS (
            SELECT 1 FROM public.safety_operations
            WHERE subjects @> ARRAY[${subject}::uuid]
              AND request_metadata->>'purpose' = 'ACCOUNT_DELETION_V1'
              AND state IN ('REQUESTED', 'HELD', 'RECOVERY_REQUIRED')
          ) AS restricted
        `
      : await this.prisma.$queryRaw<Array<{ restricted: boolean }>>`
      SELECT NOT EXISTS (SELECT 1 FROM public.auth_lifecycle_current WHERE subject=${subject}::uuid
                         AND event->>'state'='ACTIVE')
        OR (${sessionId ?? null}::text IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM public.identity_sessions i JOIN public.auth_lifecycle_current c ON c.subject=i.user_id
          WHERE i.user_id=${subject}::uuid AND i.id::text=${sessionId ?? null}::text AND c.eligible
            AND i.revoked_at IS NULL AND i.expires_at>(clock_timestamp() AT TIME ZONE 'UTC')))
        OR EXISTS (
        SELECT 1
          FROM safety_operations
         WHERE subjects @> ARRAY[${subject}::uuid]
           AND request_metadata->>'purpose' = 'ACCOUNT_DELETION_V1'
           AND state IN ('REQUESTED', 'HELD', 'RECOVERY_REQUIRED')
      ) AS restricted
    `;
    if (pending.length !== 1 || pending[0]?.restricted !== false) {
      throw new UnauthorizedException("Invalid credentials");
    }
  }

  private requireText(value: string, field: string): string {
    if (typeof value !== "string" || value.trim().length === 0)
      throw new BadRequestException(`${field} is required`);
    return value.trim();
  }

  private requireEmail(value: string): string {
    const email = this.requireText(value, "email").toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email))
      throw new BadRequestException("email must be valid");
    return email;
  }
}
