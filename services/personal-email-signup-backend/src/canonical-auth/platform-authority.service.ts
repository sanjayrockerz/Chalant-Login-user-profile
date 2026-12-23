import {
  GatewayTimeoutException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.module";
import {
  AccountEligibility,
  AuthorityRequestBinding,
  AuthorityObservationEnvelope,
  DesignationObservation,
  PLATFORM_AUTHORITY_VERSION,
  RequesterAuthorityResponse,
  TargetAuthorityResponse,
} from "./platform-authority.types";

const MAX_TARGETS = 100;
const TRANSACTION_TIMEOUT_MS = 1_800;
const RESPONSE_TTL_MS = 2_000;

interface RawObservation {
  observed_at: Date;
  auth_subject: string;
  user_exists: boolean;
  account_status: string | null;
  account_status_revision: number | null;
  email_verified: boolean | null;
  lifecycle_revision: string | null;
  lifecycle_status: string | null;
  lifecycle_suspended: boolean | null;
  lifecycle_disabled: boolean | null;
  lifecycle_eligible: boolean | null;
  tombstone_revision: string | null;
  designation_facts: Record<string, { state: string; revision: string }> | null;
  pending_account_fences: Array<[string, string, string, string]> | null;
}

interface SubjectFacts {
  subject: string;
  accountEligibility: AccountEligibility;
  accountStatus: "ACTIVE" | "SUSPENDED" | "DISABLED" | "UNKNOWN";
  lifecycleStatus:
    | "ACTIVE"
    | "DEACTIVATED"
    | "PENDING_DELETION"
    | "DELETION_IN_PROGRESS"
    | "DELETED"
    | "UNKNOWN";
  accountStatusRevision: number | null;
  lifecycleRevision: string | null;
  tombstoneRevision: string | null;
  curatorDesignation: DesignationObservation;
  curatorRevision: string | null;
  creatorDesignation: DesignationObservation;
  creatorRevision: string | null;
  revisionMaterial: unknown[];
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isLifecycleStatus(
  value: string | null,
): SubjectFacts["lifecycleStatus"] {
  switch (value) {
    case "ACTIVE":
    case "DEACTIVATED":
    case "PENDING_DELETION":
    case "DELETION_IN_PROGRESS":
    case "DELETED":
      return value;
    default:
      return "UNKNOWN";
  }
}

function asRevision(value: string | null): string | null {
  return value === null ? null : String(value);
}

function mapFacts(row: RawObservation): SubjectFacts {
  const facts = row.designation_facts ?? {};
  const curator = facts.CURATOR;
  const creator = facts.CREATOR;
  const lifecycleStatus = isLifecycleStatus(row.lifecycle_status);
  const accountStatus =
    row.account_status === "ACTIVE" ||
    row.account_status === "SUSPENDED" ||
    row.account_status === "DISABLED"
      ? row.account_status
      : "UNKNOWN";
  const tombstoneRevision = asRevision(row.tombstone_revision);
  const lifecycleRevision = asRevision(row.lifecycle_revision);
  let accountEligibility: AccountEligibility;

  if (tombstoneRevision !== null) {
    accountEligibility = row.user_exists ? "CONFLICT" : "DELETED";
  } else if (!row.user_exists) {
    accountEligibility = "UNRESOLVED";
  } else if (
    row.lifecycle_revision === null ||
    row.lifecycle_eligible === null ||
    row.lifecycle_suspended === null ||
    row.lifecycle_disabled === null ||
    lifecycleStatus === "UNKNOWN"
  ) {
    accountEligibility = "UNRESOLVED";
  } else {
    const statusConsistent =
      (accountStatus === "ACTIVE" &&
        !row.lifecycle_suspended &&
        !row.lifecycle_disabled) ||
      (accountStatus === "SUSPENDED" &&
        row.lifecycle_suspended &&
        !row.lifecycle_disabled) ||
      (accountStatus === "DISABLED" &&
        row.lifecycle_disabled &&
        !row.lifecycle_suspended);
    const pendingFenceCount = row.pending_account_fences?.length ?? 0;
    const eligibilityConsistent =
      row.lifecycle_eligible ===
      (statusConsistent &&
        accountStatus === "ACTIVE" &&
        row.email_verified === true &&
        lifecycleStatus === "ACTIVE" &&
        pendingFenceCount === 0);

    if (!statusConsistent || !eligibilityConsistent) {
      accountEligibility = "CONFLICT";
    } else if (row.lifecycle_eligible) {
      accountEligibility = "ELIGIBLE";
    } else if (
      accountStatus !== "ACTIVE" ||
      lifecycleStatus !== "ACTIVE" ||
      pendingFenceCount > 0
    ) {
      accountEligibility = "RESTRICTED";
    } else {
      accountEligibility = "INELIGIBLE";
    }
  }

  const designation = (
    fact: { state: string; revision: string } | undefined,
  ): [DesignationObservation, string | null] => {
    if (accountEligibility === "DELETED") return ["NOT_APPLICABLE", null];
    if (accountEligibility === "UNRESOLVED") return ["UNRESOLVED", null];
    if (accountEligibility === "CONFLICT") return ["CONFLICT", null];
    if (!fact) return ["ABSENT", null];
    if (fact.state === "CURRENT") return ["CURRENT", String(fact.revision)];
    if (fact.state === "REVOKED") return ["REVOKED", String(fact.revision)];
    return ["CONFLICT", null];
  };

  const [curatorDesignation, curatorRevision] = designation(curator);
  const [creatorDesignation, creatorRevision] = designation(creator);

  return {
    subject: row.auth_subject,
    accountEligibility,
    accountStatus,
    lifecycleStatus,
    accountStatusRevision: row.account_status_revision,
    lifecycleRevision,
    tombstoneRevision,
    curatorDesignation,
    curatorRevision,
    creatorDesignation,
    creatorRevision,
    revisionMaterial: [
      row.auth_subject,
      row.user_exists,
      accountStatus,
      row.account_status_revision,
      row.email_verified,
      lifecycleStatus,
      lifecycleRevision,
      row.lifecycle_suspended,
      row.lifecycle_disabled,
      row.lifecycle_eligible,
      tombstoneRevision,
      curatorDesignation,
      curatorRevision,
      creatorDesignation,
      creatorRevision,
      row.pending_account_fences ?? [],
    ],
  };
}

@Injectable()
export class PlatformAuthorityService {
  constructor(private readonly db: PrismaService) {}

  private validateDeadline(deadlineUnixMs: number): void {
    const remaining = deadlineUnixMs - Date.now();
    if (
      !Number.isSafeInteger(deadlineUnixMs) ||
      remaining <= 0 ||
      remaining > 5_000
    ) {
      throw new GatewayTimeoutException("Authority request deadline expired");
    }
  }

  private async observeSubjects(
    subjects: string[],
    deadlineUnixMs: number,
  ): Promise<{ observedAt: Date; facts: SubjectFacts[] }> {
    this.validateDeadline(deadlineUnixMs);
    if (subjects.length === 0 || subjects.length > MAX_TARGETS + 1) {
      throw new ServiceUnavailableException(
        "Invalid authority observation set",
      );
    }

    const subjectList = Prisma.join(
      subjects.map((subject) => Prisma.sql`${subject}::uuid`),
    );
    try {
      const rows = await this.db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '1200ms'`;
          return tx.$queryRaw<RawObservation[]>(Prisma.sql`
            WITH requested(auth_subject) AS (
              SELECT unnest(ARRAY[${subjectList}]::uuid[])
            )
            SELECT transaction_timestamp() AS observed_at,
                   requested.auth_subject::text AS auth_subject,
                   user_row.id IS NOT NULL AS user_exists,
                   user_row."accountStatus"::text AS account_status,
                   user_row.account_status_version AS account_status_revision,
                   user_row."isVerified" AS email_verified,
                   lifecycle.revision::text AS lifecycle_revision,
                   lifecycle.voluntary AS lifecycle_status,
                   lifecycle.suspended AS lifecycle_suspended,
                   lifecycle.disabled AS lifecycle_disabled,
                   current_state.eligible AS lifecycle_eligible,
                   tombstone.lifecycle_revision::text AS tombstone_revision,
                   COALESCE(designations.facts, '{}'::jsonb) AS designation_facts,
                   COALESCE(fences.rows, '[]'::jsonb) AS pending_account_fences
              FROM requested
              LEFT JOIN public."User" AS user_row
                ON user_row.id = requested.auth_subject
              LEFT JOIN auth_lifecycle.account AS lifecycle
                ON lifecycle.subject = requested.auth_subject
              LEFT JOIN public.auth_lifecycle_current AS current_state
                ON current_state.subject = requested.auth_subject
              LEFT JOIN public.account_deletion_tombstones AS tombstone
                ON tombstone.auth_subject = requested.auth_subject
              LEFT JOIN LATERAL (
                SELECT jsonb_object_agg(
                         designation.designation::text,
                         jsonb_build_object(
                           'state', designation.state::text,
                           'revision', designation.revision::text
                         )
                       ) AS facts
                  FROM public.platform_designation_facts AS designation
                 WHERE designation.auth_subject = requested.auth_subject
              ) AS designations ON TRUE
              LEFT JOIN LATERAL (
                SELECT jsonb_agg(
                         jsonb_build_array(
                           operation.id::text,
                           operation.state::text,
                           operation.updated_at,
                           operation.request_hash
                         ) ORDER BY operation.id
                       ) AS rows
                  FROM public.safety_operations AS operation
                 WHERE operation.subjects @> ARRAY[requested.auth_subject]::uuid[]
                   AND operation.request_metadata->>'purpose' = 'ACCOUNT_DELETION_V1'
                   AND operation.state IN ('REQUESTED','HELD','RECOVERY_REQUIRED')
              ) AS fences ON TRUE
             ORDER BY requested.auth_subject
          `);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          maxWait: 400,
          timeout: TRANSACTION_TIMEOUT_MS,
        },
      );
      if (rows.length !== subjects.length) {
        throw new ServiceUnavailableException(
          "Authority source returned incomplete subject coverage",
        );
      }
      this.validateDeadline(deadlineUnixMs);
      const facts = rows.map(mapFacts);
      const observedAt = rows[0]?.observed_at;
      if (
        !(observedAt instanceof Date) ||
        rows.some((row) => row.observed_at.getTime() !== observedAt.getTime())
      ) {
        throw new ServiceUnavailableException(
          "Auth authority source returned inconsistent observation time",
        );
      }
      return { observedAt, facts };
    } catch (error) {
      if (error instanceof GatewayTimeoutException) throw error;
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        "Auth authority source is unavailable",
      );
    }
  }

  private envelope(
    request: AuthorityRequestBinding,
    observedAt: Date,
    facts: SubjectFacts[],
  ): AuthorityObservationEnvelope {
    const expiresAt = new Date(
      Math.min(observedAt.getTime() + RESPONSE_TTL_MS, request.deadlineUnixMs),
    );
    if (expiresAt.getTime() <= Date.now()) {
      throw new GatewayTimeoutException("Authority observation expired");
    }
    return {
      contractVersion: 1,
      providerVersion: PLATFORM_AUTHORITY_VERSION,
      requestAttemptId: request.requestAttemptId,
      actorAuthSubject: request.actorAuthSubject,
      scopeDigest: request.scopeDigest,
      intentDigest: request.intentDigest,
      observedAt: observedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      authorityRevision: digest(
        facts
          .slice()
          .sort((a, b) => a.subject.localeCompare(b.subject))
          .map((fact) => fact.revisionMaterial),
      ),
    };
  }

  private requesterView(fact: SubjectFacts) {
    return {
      accountEligibility: fact.accountEligibility,
      curatorDesignation: fact.curatorDesignation,
      accountStatus: fact.accountStatus,
      lifecycleStatus: fact.lifecycleStatus,
      accountStatusRevision: fact.accountStatusRevision,
      lifecycleRevision: fact.lifecycleRevision ?? fact.tombstoneRevision,
      designationRevision: fact.curatorRevision,
    };
  }

  async observeRequester(
    request: AuthorityRequestBinding,
  ): Promise<RequesterAuthorityResponse> {
    if (request.action !== "REQUESTER_AUTHORITY_OBSERVE") {
      throw new ServiceUnavailableException("Unsupported authority action");
    }
    const { observedAt, facts } = await this.observeSubjects(
      [request.actorAuthSubject],
      request.deadlineUnixMs,
    );
    const fact = facts.find(
      (candidate) => candidate.subject === request.actorAuthSubject,
    );
    if (!fact) {
      throw new ServiceUnavailableException(
        "Auth authority source omitted the requesting subject",
      );
    }
    const requester = this.requesterView(fact);
    const outcome =
      fact.accountEligibility === "CONFLICT" ||
      fact.curatorDesignation === "CONFLICT"
        ? "CONFLICT"
        : fact.accountEligibility === "UNRESOLVED" ||
            fact.curatorDesignation === "UNRESOLVED"
          ? "UNRESOLVED"
          : fact.accountEligibility === "ELIGIBLE" &&
              fact.curatorDesignation === "CURRENT"
            ? "AUTHORIZED"
            : "DENIED";
    return {
      ...this.envelope(request, observedAt, facts),
      outcome,
      complete: true,
      requester,
    };
  }

  async observeTargets(
    request: AuthorityRequestBinding,
  ): Promise<TargetAuthorityResponse> {
    if (
      request.action !== "TARGET_AUTHORITY_OBSERVE" ||
      !request.targetAuthSubjects ||
      request.targetAuthSubjects.length === 0 ||
      request.targetAuthSubjects.length > MAX_TARGETS
    ) {
      throw new ServiceUnavailableException("Invalid authority target set");
    }
    const targets = request.targetAuthSubjects;
    if (
      targets.some(
        (subject, index) => index > 0 && subject <= targets[index - 1],
      )
    ) {
      throw new ServiceUnavailableException(
        "Authority targets must be unique and canonically ordered",
      );
    }
    const uniqueObservationSubjects = Array.from(
      new Set([request.actorAuthSubject, ...targets]),
    ).sort();
    const { observedAt, facts } = await this.observeSubjects(
      uniqueObservationSubjects,
      request.deadlineUnixMs,
    );
    const requester = facts.find(
      (candidate) => candidate.subject === request.actorAuthSubject,
    );
    if (!requester) {
      throw new ServiceUnavailableException(
        "Auth authority source omitted the requesting subject",
      );
    }
    const authorized =
      requester.accountEligibility === "ELIGIBLE" &&
      requester.curatorDesignation === "CURRENT";
    if (!authorized) {
      return {
        ...this.envelope(request, observedAt, [requester]),
        outcome: "DENIED",
        complete: false,
        requestedSubjectsDigest: digest(targets),
        requestedCount: targets.length,
        coveredCount: 0,
        targets: [],
      };
    }

    const targetFacts = targets.map((subject) =>
      facts.find((fact) => fact.subject === subject),
    );
    const presentTargetFacts = targetFacts.filter(
      (fact): fact is SubjectFacts => fact !== undefined,
    );
    const returnedSubjects = presentTargetFacts.map((fact) => fact.subject);
    if (
      presentTargetFacts.length !== targets.length ||
      returnedSubjects.some((subject, index) => subject !== targets[index])
    ) {
      throw new ServiceUnavailableException(
        "Auth authority source returned mismatched target coverage",
      );
    }
    return {
      ...this.envelope(request, observedAt, facts),
      outcome: "COMPLETE",
      complete: true,
      requestedSubjectsDigest: digest(targets),
      requestedCount: targets.length,
      coveredCount: presentTargetFacts.length,
      targets: presentTargetFacts.map((fact) => ({
        authSubject: fact.subject,
        accountEligibility: fact.accountEligibility,
        creatorDesignation: fact.creatorDesignation,
        accountStatus: fact.accountStatus,
        lifecycleStatus: fact.lifecycleStatus,
        accountStatusRevision: fact.accountStatusRevision,
        lifecycleRevision: fact.lifecycleRevision ?? fact.tombstoneRevision,
        designationRevision: fact.creatorRevision,
      })),
    };
  }
}
