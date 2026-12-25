export const downstream = [
  "chat",
  "matching",
  "realtime",
  "community",
  "messaging",
] as const;
export type Consumer = "profile" | (typeof downstream)[number];
type KeySet = { active: string; keys: Record<string, string> };
export type Ring = Record<string, KeySet>;
type Recipient = {
  origin: string;
  purposes: string[];
  auth: KeySet;
  consumer: KeySet;
};
const own = (v: object, k: string) =>
  Boolean(Object.prototype.hasOwnProperty.call(v, k));
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validate(r: KeySet, secrets: Set<string>, bounded = false) {
  if (
    !record(r) ||
    !record(r.keys) ||
    typeof r.active !== "string" ||
    !own(r.keys, r.active) ||
    (bounded && Object.keys(r.keys).length > 8)
  )
    throw Error("Lifecycle key absent or unbounded");
  for (const [kid, k] of Object.entries(r.keys)) {
    if (
      !/^[a-zA-Z0-9_-]{1,48}$/.test(kid) ||
      typeof k !== "string" ||
      !/^[0-9a-f]{64}$/.test(k) ||
      secrets.has(k)
    )
      throw Error("Invalid or shared lifecycle key");
    secrets.add(k);
  }
}
function local(origin: string) {
  if (
    typeof origin !== "string" ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
    new URL(origin).origin !== origin
  )
    throw Error("Local lifecycle endpoint required");
  return origin;
}
export function registry() {
  const secrets = new Set<string>();
  const legacy = JSON.parse(process.env.ACCOUNT_LIFECYCLE_KEYS || "{}") as Ring;
  for (const role of ["auth", "profile", "operator", "snapshot"])
    validate(legacy[role], secrets);
  if (own(legacy, "community")) validate(legacy.community, secrets);
  const auth = local(process.env.ACCOUNT_LIFECYCLE_AUTH_URL || "");
  const profile = local(process.env.ACCOUNT_LIFECYCLE_PROFILE_URL || "");
  const origins = new Set([auth, profile]);
  if (origins.size !== 2) throw Error("Duplicate lifecycle origin");
  const configured = JSON.parse(
    process.env.ACCOUNT_LIFECYCLE_CONSUMERS ?? "{}",
  ) as Record<string, Recipient>;
  if (!record(configured)) throw Error("Invalid lifecycle registry");
  const peers = new Map<
    Consumer,
    { base: string; purposes: string[]; ring: Ring }
  >();
  peers.set("profile", {
    base: profile + "/api/v1",
    purposes: ["current", "journal"],
    ring: legacy,
  });
  for (const [name, r] of Object.entries(configured)) {
    if (
      !downstream.some((id) => id === name) ||
      !record(r) ||
      Object.keys(r).sort().join(",") !== "auth,consumer,origin,purposes" ||
      !Array.isArray(r.purposes) ||
      r.purposes.length > 3 ||
      new Set(r.purposes).size !== r.purposes.length ||
      !r.purposes.every(
        (p) =>
          p === "current" ||
          p === "journal" ||
          (name === "messaging" && p === "message-storage"),
      ) ||
      origins.has(local(r.origin))
    )
      throw Error("Invalid lifecycle recipient");
    validate(r.auth, secrets, true);
    validate(r.consumer, secrets, true);
    origins.add(r.origin);
    peers.set(name as Consumer, {
      base: r.origin,
      purposes: r.purposes,
      ring: { auth: r.auth, [name]: r.consumer },
    });
  }
  return { legacy, auth, peers };
}
