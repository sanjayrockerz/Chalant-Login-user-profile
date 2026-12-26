import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import type { PrismaClient } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.module";

export interface CuratorDecision {
  origin: "COMMUNITY" | "CHALANT";
  decisionId: string;
  revision: string;
  scopeId: string;
  authSubject: string;
}

export interface CuratorDecisionOwner {
  // Authenticated owner lookup, independent of the caller's assertion. APPROVED
  // binds current decision maker, consent, mapping, eligibility and restrictions.
  current(intent: CuratorDecision): Promise<
    CuratorDecision & {
      decision: "APPROVED" | "DENIED" | "PENDING";
      expiresAt: number;
    }
  >;
}
export const CURATOR_DECISION_OWNER = Symbol("CURATOR_DECISION_OWNER");

export interface Observation {
  authSubject: string;
  outcome: "CURRENT" | "PENDING" | "DENIED" | "CONFLICT";
  designationRevision: string | null;
  expiresAt: number;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fields = [
  "origin",
  "scopeId",
  "decisionId",
  "revision",
  "authSubject",
] as const;
export function validateDecision(input: CuratorDecision) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== fields.length ||
    !fields.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(input, k) &&
        typeof input[k] === "string",
    ) ||
    !uuid.test(input.authSubject) ||
    !uuid.test(input.decisionId) ||
    !/^[1-9][0-9]{0,18}$/.test(input.revision) ||
    BigInt(input.revision) > 9223372036854775807n ||
    !(input.origin === "COMMUNITY"
      ? uuid.test(input.scopeId)
      : input.origin === "CHALANT" && input.scopeId === "GLOBAL")
  ) {
    throw new BadRequestException("Invalid designation binding");
  }
}

function closed(
  authSubject: string,
  outcome: Exclude<Observation["outcome"], "CURRENT"> = "PENDING",
): Observation {
  return { authSubject, outcome, designationRevision: null, expiresAt: 0 };
}

@Injectable()
export class CuratorDesignationService {
  constructor(
    @Inject(PrismaService) private readonly db: Pick<PrismaClient, "$queryRaw">,
    @Inject(CURATOR_DECISION_OWNER)
    private readonly owner: CuratorDecisionOwner,
  ) {}

  async observe(authSubject: string): Promise<Observation> {
    if (typeof authSubject !== "string" || !uuid.test(authSubject))
      throw new BadRequestException("Invalid Auth subject");
    try {
      const [row] = await this.db.$queryRaw<
        { value: Observation }[]
      >`SELECT public.auth_curator_observe(${authSubject}::uuid) AS value`;
      const value = row?.value;
      if (
        value?.authSubject === authSubject &&
        Number.isSafeInteger(value.expiresAt) &&
        value.expiresAt > Date.now()
      ) {
        if (
          value.outcome === "CURRENT" &&
          typeof value.designationRevision === "string" &&
          /^[1-9][0-9]*$/.test(value.designationRevision)
        )
          return value;
        if (value.outcome === "DENIED") return closed(authSubject, "DENIED");
      }
    } catch {
      /* No cached substitute during recovery. */
    }
    return closed(authSubject);
  }

  private async confirm(intent: CuratorDecision, deadline: number) {
    const check = await this.owner.current({ ...intent });
    if (!check) return { failure: "PENDING" as const };
    if (!fields.every((k) => check[k] === intent[k]))
      return { failure: "CONFLICT" as const };
    // Community uses zero validity for a non-cacheable explicit refusal.
    // Never interpret a missing or expired approval as a refusal or grant.
    if (check.decision === "DENIED" && check.expiresAt === 0)
      return { failure: "DENIED" as const };
    if (
      !Number.isSafeInteger(check.expiresAt) ||
      Math.min(check.expiresAt, deadline) <= Date.now()
    )
      return { failure: "PENDING" as const };
    if (check.decision === "DENIED") return { failure: "DENIED" as const };
    if (check.decision !== "APPROVED") return { failure: "PENDING" as const };
    return { expiresAt: Math.min(check.expiresAt, deadline) };
  }

  async ensure(
    input: CuratorDecision,
    deadline = Date.now() + 5000,
  ): Promise<CuratorDecision & Observation> {
    validateDecision(input);
    const intent = { ...input };
    const { origin, decisionId, revision, scopeId, authSubject } = intent;
    const refuse = (why?: Exclude<Observation["outcome"], "CURRENT">) => ({
      ...intent,
      ...closed(authSubject, why),
    });
    if (
      !Number.isSafeInteger(deadline) ||
      deadline <= Date.now() ||
      deadline > Date.now() + 5000
    )
      return refuse();
    try {
      const approval = await this.confirm(intent, deadline);
      if (approval.failure) return refuse(approval.failure);
      const [row] = await this.db.$queryRaw<{ outcome: string }[]>`
        SELECT public.auth_curator_ensure(${origin}, ${decisionId}::uuid, ${revision}::bigint,
          ${scopeId}, ${authSubject}::uuid, ${approval.expiresAt}::bigint) AS outcome`;
      if (row?.outcome !== "CURRENT")
        return refuse(
          row?.outcome === "CONFLICT" || row?.outcome === "DENIED"
            ? row.outcome
            : "PENDING",
        );
      // No remote checks while locked. A committed fact remains platform-owned
      // even if the decision is subsequently withdrawn or the client crashes.
      const recheck = await this.confirm(intent, deadline);
      if (recheck.failure) return refuse(recheck.failure);
      const observation = await this.observe(authSubject);
      if (observation.outcome !== "CURRENT") return refuse(observation.outcome);
      const expiresAt = Math.min(observation.expiresAt, recheck.expiresAt);
      return expiresAt > Date.now()
        ? { ...intent, ...observation, expiresAt }
        : refuse();
    } catch {
      return refuse();
    }
  }
}
