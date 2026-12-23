import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Injectable,
  Logger,
  Post,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { authLifecycleInstrumentation as metrics } from "./lifecycle-instrumentation";
import {
  attest,
  digest,
  enabled,
  lifecyclePost,
  receive,
} from "./lifecycle-transport";

type Row = Record<string, unknown>;
const uuid = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
function shape(input: unknown, keys: string): input is Row {
  return (
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.keys(input).sort().join(",") === keys
  );
}
export function validReceipt(input: unknown, event: Row) {
  return (
    shape(
      input,
      "consumer,currentRevision,digest,eventId,outcome,quarantined,revision,subject",
    ) &&
    input.consumer === "profile" &&
    input.subject === event.subject &&
    input.eventId === event.eventId &&
    input.revision === event.revision &&
    input.digest === digest(event) &&
    Number.isSafeInteger(input.currentRevision) &&
    Number(input.currentRevision) >= 0 &&
    typeof input.quarantined === "boolean" &&
    ["applied", "duplicate", "gap", "conflict"].some((v) => v === input.outcome)
  );
}
@Injectable()
export class LifecycleDelivery {
  private db?: Pool;
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private lastScheduledAt?: number;
  private readonly log = new Logger(LifecycleDelivery.name);
  async onModuleInit() {
    if (!enabled()) return;
    const connectionString = process.env.AUTH_LIFECYCLE_DATABASE_URL;
    if (
      !connectionString ||
      new URL(connectionString).hostname !== "127.0.0.1" ||
      !process.env.AUTH_ACCOUNT_DELETION_ENABLED ||
      process.env.AUTH_ACCOUNT_DELETION_ENABLED !== "true"
    )
      throw Error("Missing local lifecycle configuration");
    const endpoint = new URL(connectionString);
    for (const source of [
      process.env.DATABASE_URL_AUTH,
      process.env.AUTH_SAFETY_DATABASE_URL,
    ]) {
      const app = new URL(source || "");
      if (
        !["postgres:", "postgresql:"].includes(endpoint.protocol) ||
        !endpoint.username ||
        !endpoint.port ||
        endpoint.host !== app.host ||
        endpoint.pathname !== app.pathname ||
        app.username === endpoint.username ||
        endpoint.search ||
        endpoint.hash
      )
        throw Error("Invalid delivery identity");
    }
    this.db = new Pool({
      connectionString,
      max: 4,
      connectionTimeoutMillis: 1500,
      statement_timeout: 1500,
    });
    this.db.on("error", () =>
      this.log.warn("Lifecycle connection unavailable"),
    );
    const { rows } = await this.db.query<{
      safe: boolean;
    }>(`SELECT NOT (rolsuper OR rolcreaterole OR rolbypassrls OR rolcreatedb OR rolreplication OR
 has_schema_privilege('auth_lifecycle','CREATE') OR has_schema_privilege('public','CREATE') OR
 EXISTS (SELECT FROM pg_roles r WHERE (r.rolsuper OR r.rolcreaterole OR r.rolbypassrls OR r.rolcreatedb OR r.rolreplication) AND pg_has_role(r.oid,'MEMBER')) OR
 has_table_privilege('public."User"','SELECT,UPDATE,DELETE,INSERT') OR
 has_function_privilege('public.auth_lifecycle_due(integer)','EXECUTE') OR
 has_table_privilege('auth_lifecycle.journal','INSERT,UPDATE,DELETE') OR has_table_privilege('auth_lifecycle.delivery','UPDATE')) AND
 has_table_privilege('public.auth_lifecycle_current','SELECT') AND
 has_table_privilege('public.auth_lifecycle_journal','SELECT') AND
 has_table_privilege('auth_lifecycle.nonce','INSERT') AND
 has_table_privilege('auth_lifecycle.nonce','DELETE') AND
 has_function_privilege('auth_lifecycle.settle(uuid,uuid,bigint,jsonb)','EXECUTE') AND
 has_function_privilege('auth_lifecycle.claim_profile()','EXECUTE') AS safe FROM pg_roles WHERE rolname=current_user`);
    if (!rows[0]?.safe) throw Error("Invalid lifecycle delivery role");
    if (
      process.env.NODE_ENV === "test" &&
      process.env.AUTH_LIFECYCLE_DISPATCH_PAUSED === "true"
    )
      return;
    this.timer = setInterval(() => {
      const scheduledAt = performance.now();
      if (this.lastScheduledAt !== undefined) {
        metrics.record(
          "worker_scheduling_delay",
          Math.max(0, scheduledAt - this.lastScheduledAt - 200),
        );
      }
      this.lastScheduledAt = scheduledAt;
      metrics.increment("workerTicks");
      if (this.active === undefined)
        this.active = this.drain()
          .catch(() => this.log.warn("Lifecycle drain unavailable"))
          .finally(() => {
            this.active = undefined;
          });
    }, 200);
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.active;
    await this.db?.end();
    metrics.shutdown();
  }
  private pool() {
    if (!this.db) throw new ServiceUnavailableException();
    return this.db;
  }
  private async drain() {
    const drainStart = performance.now();
    const db = this.pool();
    const claimStart = performance.now();
    let rows: Array<{ token: string; payload: Row }>;
    try {
      ({ rows } = await db.query<{ token: string; payload: Row }>(
        "SELECT * FROM auth_lifecycle.claim_profile()",
      ));
      metrics.record(
        "outbox_claim_query_elapsed",
        performance.now() - claimStart,
      );
    } catch (error) {
      metrics.record(
        "outbox_claim_query_elapsed",
        performance.now() - claimStart,
        true,
      );
      throw error;
    }
    metrics.increment("outboxRowsClaimed", rows.length);
    metrics.setPoolState(db.totalCount, db.idleCount, db.waitingCount);
    await Promise.allSettled(
      rows.map(async ({ token, payload }) => {
        let receipt: unknown = null;
        const preparationStart = performance.now();
        const deliveryStart = performance.now();
        metrics.increment("deliveryAttempts");
        try {
          const response = await lifecyclePost<unknown>("deliver", payload);
          metrics.record(
            "signed_http_delivery",
            performance.now() - deliveryStart,
          );
          const validationStart = performance.now();
          if (validReceipt(response, payload)) {
            receipt = response;
            metrics.increment("acknowledgments");
            if ((response as Row).outcome === "duplicate")
              metrics.increment("duplicates");
          } else {
            metrics.increment("invalidReceipts");
          }
          metrics.record(
            "receipt_validation",
            performance.now() - validationStart,
            receipt === null,
          );
        } catch {
          metrics.increment("deliveryFailures");
          metrics.record(
            "signed_http_delivery",
            performance.now() - deliveryStart,
            true,
          );
          /* ambiguous delivery remains pending */
        }
        metrics.record(
          "delivery_preparation",
          performance.now() - preparationStart,
        );
        const settlementStart = performance.now();
        try {
          await db.query("SELECT auth_lifecycle.settle($1,$2,$3,$4)", [
            token,
            payload.subject,
            payload.revision,
            receipt,
          ]);
          metrics.record(
            "acknowledgment_settlement",
            performance.now() - settlementStart,
          );
        } catch {
          metrics.record(
            "acknowledgment_settlement",
            performance.now() - settlementStart,
            true,
          );
          this.log.warn("Lifecycle settlement pending lease recovery");
        }
      }),
    );
    metrics.record("worker_drain_total", performance.now() - drainStart);
  }
  async claim(id: string) {
    const started = performance.now();
    const r = await this.pool().query(
      "WITH expired AS (DELETE FROM auth_lifecycle.nonce WHERE expires < clock_timestamp()) INSERT INTO auth_lifecycle.nonce(id) VALUES($1) ON CONFLICT DO NOTHING",
      [id],
    );
    metrics.record(
      "nonce_claim",
      performance.now() - started,
      r.rowCount !== 1,
    );
    metrics.increment("nonceClaims");
    if (r.rowCount !== 1) metrics.increment("nonceReplays");
    return r.rowCount === 1;
  }
  async query(purpose: string, input: unknown) {
    const db = this.pool();
    if (
      purpose === "community-disposition" &&
      shape(input, "operationId,revision,subject,version") &&
      input.version === 1 &&
      uuid(input.subject) &&
      uuid(input.operationId) &&
      Number.isSafeInteger(input.revision) &&
      Number(input.revision) > 0
    ) {
      const { rows } = await db.query<{ policy: string | null }>(
        "SELECT policy FROM auth_lifecycle.disposition WHERE subject=$1 AND terminal_op=$2 AND terminal_revision=$3 AND status IN ('AWAITING_CONSUMERS','UNRESOLVED')",
        [input.subject, input.operationId, input.revision],
      );
      if (rows.length !== 1) throw new BadRequestException();
      return { ...input, disposition: rows[0].policy ?? "UNRESOLVED" };
    }
    if (
      purpose === "current" &&
      shape(input, "subjects") &&
      Array.isArray(input.subjects) &&
      input.subjects.length > 0 &&
      input.subjects.length <= 100 &&
      input.subjects.every(uuid)
    ) {
      metrics.increment("eligibilityCalls");
      metrics.increment("eligibilitySubjects", input.subjects.length);
      const started = performance.now();
      try {
        const { rows } = await db.query<Row>(
          "SELECT subject,revision::float8 AS revision,eligible FROM public.auth_lifecycle_current WHERE subject=ANY($1::uuid[]) ORDER BY subject",
          [input.subjects],
        );
        metrics.record(
          "auth_eligibility_database",
          performance.now() - started,
        );
        metrics.increment("eligibilityRows", rows.length);
        metrics.setPoolState(db.totalCount, db.idleCount, db.waitingCount);
        return { accounts: rows };
      } catch (error) {
        metrics.record(
          "auth_eligibility_database",
          performance.now() - started,
          true,
        );
        throw error;
      }
    }
    if (
      purpose === "journal" &&
      shape(input, "after,subject") &&
      uuid(input.subject) &&
      Number.isSafeInteger(input.after) &&
      Number(input.after) >= 0
    ) {
      const { rows } = await db.query<{ event: Row }>(
        "SELECT event FROM public.auth_lifecycle_journal WHERE subject=$1 AND revision>$2 ORDER BY revision LIMIT 100",
        [input.subject, input.after],
      );
      return { events: rows.map((r) => r.event) };
    }
    if (
      purpose === "snapshot" &&
      shape(input, "incident,reason,subject") &&
      uuid(input.subject) &&
      uuid(input.incident) &&
      input.reason === "JOURNAL_UNAVAILABLE"
    ) {
      const snapshotId = randomUUID();
      const { rows } = await db.query<{ event: Row }>(
        `WITH c AS MATERIALIZED (SELECT * FROM public.auth_lifecycle_current WHERE subject=$1),
 audit AS (INSERT INTO auth_lifecycle.attestation(snapshot_id,subject,revision,incident) SELECT $2,subject,revision,$3 FROM c)
 SELECT event FROM c`,
        [input.subject, snapshotId, input.incident],
      );
      if (rows.length === 1)
        return attest({
          purpose: "RECONCILE",
          snapshotId,
          issuedAt: new Date().toISOString(),
          event: rows[0].event,
        });
    }
    throw new BadRequestException();
  }
}
@Controller("internal/account-lifecycle/v3")
export class LifecycleAuthorityController {
  constructor(private readonly delivery: LifecycleDelivery) {}
  private handle(p: string, input: unknown) {
    const started = performance.now();
    return receive(
      p,
      input,
      (id) => this.delivery.claim(id),
      (b) => this.delivery.query(p, b),
    ).finally(() =>
      metrics.record("request_acceptance", performance.now() - started),
    );
  }
  @Post("community-disposition")
  @HttpCode(200)
  communityDisposition(@Body() input: unknown) {
    return this.handle("community-disposition", input);
  }
  @Post("current") @HttpCode(200) current(@Body() input: unknown) {
    return this.handle("current", input);
  }
  @Post("journal") @HttpCode(200) journal(@Body() input: unknown) {
    return this.handle("journal", input);
  }
  @Post("snapshot") @HttpCode(200) snapshot(@Body() input: unknown) {
    return this.handle("snapshot", input);
  }
}
