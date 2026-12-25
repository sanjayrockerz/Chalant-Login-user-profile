import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  AuthSafetyPrismaService,
  PrismaService,
} from "../../prisma/prisma.module";
import { ConfigService } from "../config/config.service";
import { RedisService } from "../redis/redis.service";
import { SafetyOrderingService } from "../safety-ordering/safety-ordering.service";
import { AccountDeletionService } from "./account-deletion.service";
import { CanonicalAuthService } from "./canonical-auth.service";
import {
  newRecoverySecret,
  tokenHash as recoveryDigest,
} from "./canonical-recovery.service";
import { digest, enabled } from "./lifecycle-transport";

const AUDIENCE = "auth-account-management";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ttl = 300;
type Session = {
  subject: string;
  audience: string;
  credential: string;
  expires: number;
};
type Action =
  | "DEACTIVATE"
  | "REACTIVATE"
  | "REQUEST_DELETION"
  | "AMEND_DISPOSITION"
  | "CANCEL_DELETION"
  | "FINALIZE_DELETION";
type Decision = {
  operationId?: string;
  denied?: string;
  terminalOperationId?: string;
  revision?: number;
  state?: string;
};
type Due = {
  subject: string;
  request_id: string;
  decision_id: string;
  permanent_id: string;
  voluntary: string;
};

function sha(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function protectiveEnabled() {
  return (
    process.env.NODE_ENV === "test" && process.env.UP43CR2_ENABLED === "true"
  );
}
type ProtectiveJob = {
  operation_id: string;
  subject: string;
  action: "DEACTIVATE" | "REQUEST_DELETION";
  disposition: string | null;
  command_hash: string;
  status: string;
};
function requireEnabled() {
  if (!enabled()) throw new NotFoundException();
}
function uuid(value: unknown) {
  if (typeof value !== "string" || !UUID.test(value))
    throw new BadRequestException("A canonical UUID v4 is required");
  return value;
}
function fields(body: unknown, required: string[]): Record<string, unknown> {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== required.length ||
    !required.every((name) => Object.prototype.hasOwnProperty.call(body, name))
  ) {
    throw new BadRequestException("Invalid account management request");
  }
  return body as Record<string, unknown>;
}

@Injectable()
export class AccountManagementService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountManagementService.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;
  constructor(
    private readonly auth: CanonicalAuthService,
    private readonly redis: RedisService,
    private readonly db: PrismaService,
    private readonly writer: AuthSafetyPrismaService,
    private readonly safety: SafetyOrderingService,
    private readonly deletion: AccountDeletionService,
    private readonly config: ConfigService,
  ) {}

  private async limit(key: string, count: number) {
    const rate = await this.redis.checkRateLimit(
      "account-management:" + key,
      count,
      300,
    );
    if (!rate.allowed) throw new HttpException("Try again later", 429);
  }

  async login(body: unknown) {
    requireEnabled();
    const { email, password } = fields(body, ["email", "password"]);
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email.trim() ||
      !password.trim() ||
      email.length > 320 ||
      password.length > 1024
    )
      throw new BadRequestException("Invalid credentials");
    await this.limit("login:" + sha(email.trim().toLowerCase()), 10);
    const proof = await this.auth.verifyManagementCredentials(email, password);
    const managementToken = randomBytes(32).toString("base64url");
    const seconds =
      protectiveEnabled() &&
      process.env.UP43CR2_SHORT_MANAGEMENT_SESSION === "true"
        ? 8
        : ttl;
    const session: Session = {
      ...proof,
      audience: AUDIENCE,
      expires: Math.floor(Date.now() / 1000) + seconds,
    };
    await this.redis.set(
      AUDIENCE + ":" + sha(managementToken),
      session,
      seconds,
    );
    return { managementToken, expiresIn: seconds };
  }

  private async session(header?: string) {
    requireEnabled();
    if (
      typeof header !== "string" ||
      !/^Bearer [a-zA-Z0-9_-]{43}$/.test(header)
    )
      throw new UnauthorizedException("Restricted authentication required");
    const key = AUDIENCE + ":" + sha(header.slice(7));
    const session = await this.redis.get<Session>(key);
    if (
      !session ||
      session.audience !== AUDIENCE ||
      !Number.isSafeInteger(session.expires) ||
      session.expires <= Date.now() / 1000 ||
      !/^[a-f0-9]{64}$/.test(session.credential)
    )
      throw new UnauthorizedException("Restricted authentication required");
    return session;
  }

  async status(header: string) {
    const session = await this.session(header);
    const [row] = await this.db.$queryRaw<
      Array<{
        event: Decision;
        cleanup: string | null;
        consumers: Record<string, string>;
      }>
    >`
      SELECT c.event,so.request_metadata->>'phase' AS cleanup,
        COALESCE((SELECT jsonb_object_agg(d.consumer,d.status) FROM auth_lifecycle.delivery d
                   WHERE d.subject=c.subject AND d.revision=c.revision),'{}'::jsonb) AS consumers
      FROM public.auth_lifecycle_current c
      LEFT JOIN public.safety_operations so ON so.id=(c.event->>'terminalOperationId')::uuid
      WHERE c.subject=${session.subject}::uuid AND (c.event->>'state'='DELETED' OR EXISTS (
        SELECT 1 FROM public."User" u JOIN public.password_credentials p ON p.user_id=u.id
        WHERE u.id=c.subject AND u."isVerified"
        AND encode(sha256(convert_to(u.email||':'||p.password_hash,'UTF8')),'hex')=${session.credential}))
    `;
    if (!row)
      throw new UnauthorizedException("Restricted authentication required");
    return {
      ...row,
      authDeletionComplete: ["DELETION_IN_PROGRESS", "DELETED"].includes(
        row.event.state,
      ),
    };
  }

  async challenge(header: string, body: unknown) {
    const session = await this.session(header);
    const requestId = uuid(fields(body, ["requestId"]).requestId);
    await this.limit("challenge:" + session.subject, 5);
    const token = newRecoverySecret();
    const challengeId = randomUUID();
    const [result] = await this.writer.$queryRaw<Array<{ allowed: boolean }>>`
      SELECT public.auth_lifecycle_challenge(${session.subject}::uuid,${requestId}::uuid,
        ${challengeId}::uuid,${recoveryDigest(token)},${session.credential},${session.expires}::bigint) AS allowed`;
    if (!result?.allowed)
      throw new ConflictException("Cancellation is unavailable");
    // The same high-entropy verified-email token format as canonical recovery.
    // Only the synthetic mailbox gets the raw credential. Never return it via HTTP.
    await this.redis
      .getClient()
      .set("auth:local:challenge:" + challengeId, token, "EX", ttl);
    return { challengeId };
  }

  async change(
    action: Exclude<Action, "FINALIZE_DELETION">,
    header: string,
    key: string,
    body: unknown,
  ) {
    const session = await this.session(header);
    const operationId = uuid(key);
    const cancellation = action === "CANCEL_DELETION";
    const amendment = action === "AMEND_DISPOSITION";
    const selecting = amendment || action === "REQUEST_DELETION";
    const input = fields(
      body,
      selecting
        ? ["confirm", "disposition", ...(amendment ? ["requestId"] : [])]
        : cancellation
          ? ["confirm", "requestId", "challengeId", "token"]
          : ["confirm"],
    );
    if (input.confirm !== true)
      throw new BadRequestException("Explicit confirmation is required");
    const disposition = selecting ? input.disposition : null;
    if (
      selecting &&
      disposition !== "PUBLIC_CONTRIBUTIONS_DELETE" &&
      disposition !== "PUBLIC_CONTRIBUTIONS_ANONYMIZE"
    )
      throw new BadRequestException(
        "Explicit public contribution disposition required",
      );
    const requestId = cancellation || amendment ? uuid(input.requestId) : null;
    const challengeId = cancellation ? uuid(input.challengeId) : null;
    let tokenHash: string | null = null;
    if (cancellation) {
      if (
        typeof input.token !== "string" ||
        !input.token ||
        input.token.length > 256
      )
        throw new BadRequestException("Verification is required");
      tokenHash = recoveryDigest(input.token);
    }
    const decision = await this.decide(
      session.subject,
      operationId,
      action,
      requestId,
      session,
      challengeId,
      tokenHash,
      disposition as string | null,
    );
    if (decision.denied === "credential" || decision.denied === "challenge")
      throw new UnauthorizedException("Verification failed");
    if (decision.denied)
      throw new ConflictException("Operation unavailable in the current state");
    return decision;
  }

  private async decide(
    subject: string,
    operationId: string,
    action: Action,
    requestId: string | null,
    session: Session | null,
    challengeId: string | null = null,
    tokenHash: string | null = null,
    disposition: string | null = null,
  ) {
    const commandHash = digest([
      "auth-account-management-v3",
      subject,
      action,
      requestId,
      challengeId,
      tokenHash,
      ...(disposition ? [disposition] : []),
    ]);
    // SOC reads result.version before result.revision. The event's contract
    // version must never be persisted as the source revision.
    let acceptedProtective = false;
    const outcome = await this.safety
      .runAccountMutation<{
        revision: number | null;
        decision: Decision;
      }>({
        operationId,
        subjectId: subject,
        commandHash,
        ...(protectiveEnabled() &&
        (action === "DEACTIVATE" || action === "REQUEST_DELETION")
          ? {
              authorize: async (transaction) => {
                const [row] = await (transaction ?? this.writer).$queryRaw<
                  Array<{ allowed: boolean }>
                >`
              SELECT public.auth_protective_accept(${operationId}::uuid,${subject}::uuid,${action}::text,
                ${disposition}::text,${commandHash}::text,${session?.credential ?? null}::text,
                ${session?.expires ?? null}::bigint) AS allowed`;
                acceptedProtective = row?.allowed === true;
                return acceptedProtective;
              },
            }
          : {}),
        commit: async (tx) => {
          const [row] =
            protectiveEnabled() &&
            (action === "DEACTIVATE" || action === "REQUEST_DELETION")
              ? await tx.$queryRaw<Array<{ result: Decision }>>`
              SELECT public.auth_protective_apply(${operationId}::uuid,${subject}::uuid,${action}::text,
                ${disposition}::text,${commandHash}::text) AS result`
              : await tx.$queryRaw<Array<{ result: Decision }>>`
          SELECT public.auth_lifecycle_apply(${subject}::uuid,${disposition ? action + "/" + disposition : action}::text,${requestId}::uuid,
            ${challengeId}::uuid,${tokenHash}::text,${session?.credential ?? null}::text,
            ${session?.expires ?? null}::bigint) AS result`;
          if (!row?.result)
            throw new ServiceUnavailableException("Missing lifecycle decision");
          return {
            revision: row.result.revision ?? null,
            decision: row.result,
          };
        },
      })
      .catch((error: unknown) => {
        if (
          acceptedProtective &&
          error instanceof ConflictException &&
          error.message ===
            "Account mutation is durably waiting for its SOC resource"
        ) {
          return {
            revision: null,
            decision: {
              state: "PROTECTIVE_ACTION_PENDING",
              operationId,
            } as Decision,
          };
        }
        throw error;
      });
    return outcome.decision;
  }

  async onModuleInit() {
    if (!enabled()) return;
    if (
      this.config.get("AUTH_ACCOUNT_DELETION_ENABLED") !== true ||
      this.config.get("EMAIL_DELIVERY_ENABLED") ||
      process.env.AUTH_REQUIRE_SEPARATE_DATABASE_ROLES !== "true" ||
      process.env.AUTH_RUNTIME_DATABASE_ROLE ===
        process.env.AUTH_SAFETY_DATABASE_ROLE
    ) {
      throw new Error(
        "Local account management requires independent roles and synthetic delivery",
      );
    }
    for (const name of [
      "DATABASE_URL_AUTH",
      "AUTH_SAFETY_DATABASE_URL",
      "REDIS_URL",
      "PROFILE_ACCOUNT_DELETION_URL",
      "CHAT_ACCOUNT_DELETION_URL",
      "REALTIME_ACCOUNT_DELETION_URL",
      "PROFILE_ACCOUNT_DELETION_CLEANUP_URL",
    ]) {
      const value = process.env[name];
      if (!value && name === "PROFILE_ACCOUNT_DELETION_CLEANUP_URL") continue;
      if (
        !value ||
        !/^([a-z]+):\/\//.test(value) ||
        !["127.0.0.1", "[::1]", "localhost"].includes(new URL(value).hostname)
      )
        throw new Error("Loopback account management configuration required");
    }
    const [permissions] = await this.db.$queryRaw<Array<{ safe: boolean }>>`
      SELECT NOT has_function_privilege('public.auth_lifecycle_apply(uuid,text,uuid,uuid,text,text,bigint)','EXECUTE')
        AND NOT has_function_privilege('public.auth_lifecycle_due(integer)','EXECUTE')
        AND NOT has_function_privilege('public.auth_lifecycle_challenge(uuid,uuid,uuid,text,text,bigint)','EXECUTE')
        AND NOT has_table_privilege('public.auth_lifecycle_journal','INSERT,UPDATE,DELETE')
        AND has_table_privilege('public.auth_lifecycle_current','SELECT')
        AND has_column_privilege('auth_lifecycle.delivery','status','SELECT') AS safe`;
    if (!permissions?.safe) throw new Error("Unsafe account management role");

    const poll = () => {
      if (this.running !== undefined || this.stopping) return;
      this.running = this.finalizeDue()
        .catch(() => this.logger.warn("Due deletion poll failed"))
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(poll, 1000);
    this.timer.unref();
    poll();
  }

  async onModuleDestroy() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async recoverProtective() {
    if (!protectiveEnabled()) return;
    const jobs = await this.writer.$queryRaw<
      ProtectiveJob[]
    >`SELECT * FROM public.auth_protective_due(10)`;
    for (const job of jobs) {
      if (this.stopping) return;
      try {
        await this.decide(
          job.subject,
          job.operation_id,
          job.action,
          null,
          null,
          null,
          null,
          job.disposition,
        );
      } catch {
        this.logger.warn("Protective action deferred to durable retry");
      }
    }
  }

  async withdrawProtective(header: string, operationId: string) {
    if (!protectiveEnabled()) throw new NotFoundException();
    const session = await this.session(header);
    const [row] = await this.writer.$queryRaw<Array<{ withdrawn: boolean }>>`
      SELECT public.auth_protective_withdraw(${uuid(operationId)}::uuid,${session.subject}::uuid,
        ${session.credential}::text,${session.expires}::bigint) AS withdrawn`;
    if (!row?.withdrawn)
      throw new ConflictException("Protective action unavailable");
    return { withdrawn: true };
  }

  async finalizeDue() {
    if (protectiveEnabled()) await this.recoverProtective();
    if (!enabled() || this.config.get("AUTH_ACCOUNT_DELETION_ENABLED") !== true)
      return;
    const due = await this.writer.$queryRaw<
      Due[]
    >`SELECT * FROM public.auth_lifecycle_due(10)`;
    for (const job of due) {
      if (this.stopping) return;
      try {
        if (job.voluntary === "PENDING_DELETION") {
          const decision = await this.decide(
            job.subject,
            job.decision_id,
            "FINALIZE_DELETION",
            job.request_id,
            null,
          );
          if (
            decision.state !== "DELETION_IN_PROGRESS" ||
            decision.terminalOperationId !== job.permanent_id
          )
            continue;
        } else if (job.voluntary !== "DELETION_IN_PROGRESS") continue;
        // The initial SOC decision has committed. From PREPARING onward the
        // existing permanent recovery worker owns retries of this exact ID.
        await this.deletion.requestDeletion(job.subject, job.permanent_id);
      } catch {
        this.logger.warn("Due deletion deferred to durable retry");
      }
    }
  }
}

@Controller("auth/account")
export class AccountManagementController {
  constructor(private readonly service: AccountManagementService) {}
  @Post("login")
  @HttpCode(200)
  login(@Body() body: unknown) {
    return this.service.login(body);
  }

  @Get("status")
  status(@Headers("authorization") auth: string) {
    return this.service.status(auth);
  }

  @Post("challenge")
  @HttpCode(200)
  challenge(@Headers("authorization") auth: string, @Body() body: unknown) {
    return this.service.challenge(auth, body);
  }

  @Post("withdraw-protective")
  @HttpCode(200)
  withdrawProtective(
    @Headers("authorization") auth: string,
    @Body() body: unknown,
  ) {
    return this.service.withdrawProtective(
      auth,
      uuid(fields(body, ["operationId"]).operationId),
    );
  }

  @Post("deactivate")
  @HttpCode(200)
  deactivate(
    @Headers("authorization") auth: string,
    @Headers("idempotency-key") key: string,
    @Body() body: unknown,
  ) {
    return this.service.change("DEACTIVATE", auth, key, body);
  }
  @Post("reactivate")
  @HttpCode(200)
  reactivate(
    @Headers("authorization") auth: string,
    @Headers("idempotency-key") key: string,
    @Body() body: unknown,
  ) {
    return this.service.change("REACTIVATE", auth, key, body);
  }
  @Post("request-deletion")
  @HttpCode(200)
  requestDeletion(
    @Headers("authorization") auth: string,
    @Headers("idempotency-key") key: string,
    @Body() body: unknown,
  ) {
    return this.service.change("REQUEST_DELETION", auth, key, body);
  }
  @Post("amend-disposition")
  @HttpCode(200)
  amendDisposition(
    @Headers("authorization") auth: string,
    @Headers("idempotency-key") key: string,
    @Body() body: unknown,
  ) {
    return this.service.change("AMEND_DISPOSITION", auth, key, body);
  }
  @Post("cancel-deletion")
  @HttpCode(200)
  cancelDeletion(
    @Headers("authorization") auth: string,
    @Headers("idempotency-key") key: string,
    @Body() body: unknown,
  ) {
    return this.service.change("CANCEL_DELETION", auth, key, body);
  }
}
