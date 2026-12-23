export const PLATFORM_AUTHORITY_VERSION =
  "auth-platform-authority/1.0.0" as const;
export const PLATFORM_AUTHORITY_AUDIENCE =
  "community-creator-authority" as const;
export const PLATFORM_AUTHORITY_SCOPE =
  "community.creator_discovery.authority.observe" as const;

export interface AuthorityRequestBinding {
  contractVersion: 1;
  providerVersion: typeof PLATFORM_AUTHORITY_VERSION;
  action: "REQUESTER_AUTHORITY_OBSERVE" | "TARGET_AUTHORITY_OBSERVE";
  audience: string;
  scope: string;
  requestAttemptId: string;
  actorAuthSubject: string;
  scopeDigest: string;
  intentDigest: string;
  deadlineUnixMs: number;
  targetAuthSubjects?: string[];
}

export type AccountEligibility =
  | "ELIGIBLE"
  | "INELIGIBLE"
  | "RESTRICTED"
  | "DELETED"
  | "UNRESOLVED"
  | "CONFLICT";

export type DesignationObservation =
  | "CURRENT"
  | "ABSENT"
  | "REVOKED"
  | "NOT_APPLICABLE"
  | "UNRESOLVED"
  | "CONFLICT";

export interface AuthorityObservationEnvelope {
  contractVersion: 1;
  providerVersion: typeof PLATFORM_AUTHORITY_VERSION;
  requestAttemptId: string;
  actorAuthSubject: string;
  scopeDigest: string;
  intentDigest: string;
  observedAt: string;
  expiresAt: string;
  authorityRevision: string;
}

export interface RequesterAuthorityResponse
  extends AuthorityObservationEnvelope {
  outcome: "AUTHORIZED" | "DENIED" | "UNRESOLVED" | "CONFLICT";
  complete: true;
  requester: {
    accountEligibility: AccountEligibility;
    curatorDesignation: DesignationObservation;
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
    designationRevision: string | null;
  };
}

export interface TargetAuthorityResponse extends AuthorityObservationEnvelope {
  outcome: "COMPLETE" | "DENIED";
  complete: boolean;
  requestedSubjectsDigest: string;
  requestedCount: number;
  coveredCount: number;
  targets: Array<{
    authSubject: string;
    accountEligibility: AccountEligibility;
    creatorDesignation: DesignationObservation;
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
    designationRevision: string | null;
  }>;
}
