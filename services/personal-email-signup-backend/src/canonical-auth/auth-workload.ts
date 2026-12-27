import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { channel } from "node:diagnostics_channel";
import type { Request } from "express";
import type { InternalServiceCaller } from "./internal-service-credential-verifier";

// This is an execution hint only. Never use it to authorize an operation.
const priorities = {
  LEGACY: "P2",
  HOME_PAGE_READ: "P2",
  HOME_PAGE_CONTINUATION: "P2",
  COMMUNITY_FEED_READ: "P2",
  DISCOVER_CONTENT_READ: "P2",
  PROFILE_PUBLIC_READ: "P2",
  PROFILE_UPDATE: "P1",
  PROFILE_FOLLOW: "P1",
  PROFILE_UNFOLLOW: "P1",
  PROFILE_RESTORE_PUBLIC_VISIBILITY: "P1",
  ACCOUNT_LOGIN: "P1",
  INDEPENDENT_AUTH_CHECK: "P1",
  PROFILE_BLOCK: "P0",
  PROFILE_RESTRICT_VISIBILITY: "P0",
  SESSION_REVOCATION: "P0",
  ACCOUNT_SUSPENSION: "P0",
  REQUIRED_PROTECTIVE_RECOVERY: "P0",
} as const;
type Operation = keyof typeof priorities;
type Surface = "local" | "token-v2" | "lifecycle-current" | "safety-ordering";
export type AuthWorkload = Readonly<{
  surface: Surface;
  operation: Operation;
  priority: (typeof priorities)[Operation];
  deadlineUnixMs: number | null;
}>;

const diagnostics = channel("chalant.auth.workload");
const home: Operation[] = ["HOME_PAGE_READ", "HOME_PAGE_CONTINUATION"];
const community: Operation[] = ["COMMUNITY_FEED_READ", "DISCOVER_CONTENT_READ"];
const profile: Operation[] = [
  ...home,
  ...community,
  "PROFILE_PUBLIC_READ",
  "PROFILE_UPDATE",
  "PROFILE_FOLLOW",
  "PROFILE_UNFOLLOW",
  "PROFILE_RESTORE_PUBLIC_VISIBILITY",
  "PROFILE_BLOCK",
  "PROFILE_RESTRICT_VISIBILITY",
  "REQUIRED_PROTECTIVE_RECOVERY",
];

function enabled() {
  return (
    process.env.CHALANT_WORKLOAD_V1 === "true" &&
    (process.env.NODE_ENV === "test" || process.env.NODE_ENV === "development")
  );
}

function invalid(): never {
  throw new BadRequestException("Invalid or expired workload context");
}

// Bound the token-v2 extension before hashing. Checking the shape is not a
// trust decision. The calling service must still pass both MAC and nonce checks.
export function parseWorkload(value: unknown) {
  if (
    !enabled() ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== "deadlineUnixMs,operation,v"
  )
    invalid();
  const { v, operation, deadlineUnixMs } = value as Record<string, unknown>;
  const now = Date.now();
  if (
    v !== 1 ||
    typeof operation !== "string" ||
    operation.length > 48 ||
    operation === "LEGACY" ||
    !Object.prototype.hasOwnProperty.call(priorities, operation) ||
    typeof deadlineUnixMs !== "number" ||
    !Number.isSafeInteger(deadlineUnixMs) ||
    deadlineUnixMs <= now ||
    deadlineUnixMs > now + 5000
  )
    invalid();
  return { v, operation: operation as Operation, deadlineUnixMs };
}

function decision(
  surface: Surface,
  operation: Operation,
  deadlineUnixMs: number | null,
) {
  const workload = Object.freeze({
    surface,
    operation,
    priority: priorities[operation],
    deadlineUnixMs,
  });
  if (diagnostics.hasSubscribers) diagnostics.publish(workload);
  return workload;
}

// No ambient state. Only this invocation receives the decision. The caller
// cannot select the service, surface or class via an HTTP priority header.
export function localWorkload(
  operation:
    | "ACCOUNT_LOGIN"
    | "INDEPENDENT_AUTH_CHECK"
    | "SESSION_REVOCATION"
    | "ACCOUNT_SUSPENSION",
) {
  if (enabled()) return decision("local", operation, null);
}

export function blockWorkload(
  caller: InternalServiceCaller,
  type: string,
  stage: "request" | "inspect" | "finalize" | "abort",
) {
  if (
    enabled() &&
    type === "BLOCK" &&
    caller.id === "profile-connections-service" &&
    caller.audience === "auth-safety-ordering" &&
    caller.scope === "safety:operations:" + stage
  ) {
    return decision(
      "safety-ordering",
      stage === "request" ? "PROFILE_BLOCK" : "REQUIRED_PROTECTIVE_RECOVERY",
      null,
    );
  }
}

type Source =
  | { surface: "token-v2"; caller: InternalServiceCaller }
  | { surface: "lifecycle-current"; caller: string };

function permitted(source: Source, operation: Operation) {
  if (source.surface === "lifecycle-current") {
    return (
      (source.caller === "profile" && profile.includes(operation)) ||
      (source.caller === "community" && community.includes(operation))
    );
  }
  const { id, audience, scope } = source.caller;
  return (
    scope === "auth:token:validate" &&
    id === audience &&
    // Home's CommunityReader also authenticates the viewer for direct and
    // discovery reads before and during native materialization.
    ((id === "home-feed" &&
      (home.includes(operation) || community.includes(operation))) ||
      (id === "community-service" && community.includes(operation)))
  );
}

// Call only after credential and replay verification. Absence remains
// compatible with every existing client. Invalid extensions never downgrade.
export function verifiedWorkload(
  source: Source,
  value: unknown,
  request?: Request,
) {
  if (value === undefined) {
    if (enabled()) return decision(source.surface, "LEGACY", null);
    return;
  }
  const { operation, deadlineUnixMs } = parseWorkload(value);
  if (!permitted(source, operation))
    throw new ForbiddenException("Workload not permitted");
  if (request?.aborted || request?.res?.destroyed) invalid();
  return decision(source.surface, operation, deadlineUnixMs);
}

// A read can settle after its caller disconnects. Never return late evidence.
// This does not cancel an in-flight statement or a durable mutation.
export function requireLiveRead(workload?: AuthWorkload, request?: Request) {
  if (
    workload?.deadlineUnixMs != null &&
    (Date.now() >= workload.deadlineUnixMs ||
      request?.aborted ||
      request?.res?.destroyed)
  )
    invalid();
}
