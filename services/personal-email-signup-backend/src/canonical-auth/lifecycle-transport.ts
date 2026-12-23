import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  NotFoundException,
  UnauthorizedException,
  ServiceUnavailableException,
} from "@nestjs/common";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype)
      throw new TypeError("JSON required");
    const row = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(row)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(row[k]))
        .join(",") +
      "}"
    );
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    Number.isSafeInteger(value)
  )
    return JSON.stringify(value);
  throw new TypeError("Invalid lifecycle data");
}
export const digest = (v: unknown) =>
  createHash("sha256").update(canonical(v)).digest("hex");
const routes: Record<string, [string, string]> = {
  deliver: ["auth", "profile"],
  "community-disposition": ["community", "auth"],
  journal: ["profile", "auth"],
  current: ["profile", "auth"],
  reconcile: ["operator", "profile"],
  snapshot: ["operator", "auth"],
};
type Ring = Record<string, { active: string; keys: Record<string, string> }>;
function ring(): Ring {
  const keys = JSON.parse(process.env.ACCOUNT_LIFECYCLE_KEYS || "{}") as Ring;
  const secrets = new Set<string>();
  const roles = ["auth", "profile", "operator", "snapshot"];
  if (keys.community) roles.push("community");
  for (const role of roles) {
    const r = keys[role];
    if (!r || !Object.prototype.hasOwnProperty.call(r.keys, r.active))
      throw Error("Lifecycle key absent");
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
  return keys;
}
function url(role: string) {
  const origin =
    process.env["ACCOUNT_LIFECYCLE_" + role.toUpperCase() + "_URL"] || "";
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
    new URL(origin).origin !== origin
  )
    throw Error("Local lifecycle endpoint required");
  return (
    origin +
    (role === "profile" ? "/api/v1" : "") +
    "/internal/account-lifecycle/v3/"
  );
}
export function enabled() {
  const flag = process.env.ACCOUNT_LIFECYCLE_V3_ENABLED;
  if (!flag || flag === "false") return false;
  if (
    flag !== "true" ||
    !["test", "development"].includes(process.env.NODE_ENV || "")
  )
    throw Error("Invalid lifecycle environment");
  url("auth");
  url("profile");
  ring();
  return true;
}
type Envelope = {
  v: 3;
  purpose: string;
  from: string;
  to: string;
  kid: string;
  time: number;
  nonce: string;
  request: string | null;
  body: unknown;
  mac: string;
};
function signature(data: Omit<Envelope, "mac">) {
  const keys = ring()[data.from].keys;
  if (!Object.prototype.hasOwnProperty.call(keys, data.kid))
    throw new UnauthorizedException();
  return createHmac("sha256", Buffer.from(keys[data.kid], "hex"))
    .update("POST.lifecycle.v3." + canonical(data))
    .digest("hex");
}
function sign(
  purpose: string,
  from: string,
  to: string,
  body: unknown,
  request: string | null = null,
): Envelope {
  const fields = {
    v: 3 as const,
    purpose,
    from,
    to,
    kid: ring()[from].active,
    time: Date.now(),
    nonce: randomUUID(),
    request,
    body,
  };
  return { ...fields, mac: signature(fields) };
}
function verify(
  input: unknown,
  purpose: string,
  from: string,
  to: string,
  request: string | null = null,
): Envelope {
  try {
    const { mac, ...fields } = input as Envelope;
    if (
      fields.v === 3 &&
      fields.purpose === purpose &&
      fields.from === from &&
      fields.to === to &&
      typeof fields.kid === "string" &&
      fields.request === request &&
      Number.isSafeInteger(fields.time) &&
      Math.abs(Date.now() - fields.time) <= 30000 &&
      typeof fields.nonce === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(fields.nonce) &&
      Object.keys(fields).length === 9 &&
      "body" in fields &&
      typeof mac === "string" &&
      /^[a-f0-9]{64}$/.test(mac) &&
      timingSafeEqual(Buffer.from(mac), Buffer.from(signature(fields)))
    )
      return { ...fields, mac };
  } catch {
    /* Reject malformed envelopes uniformly. */
  }
  throw new UnauthorizedException();
}
export function attest(body: unknown) {
  return sign("attest", "snapshot", "profile", body);
}
export function attested(input: unknown) {
  return verify(input, "attest", "snapshot", "profile").body;
}
export async function receive(
  purpose: string,
  input: unknown,
  claim: (nonce: string) => Promise<boolean>,
  execute: (body: unknown) => Promise<unknown>,
) {
  if (!enabled() || !Object.prototype.hasOwnProperty.call(routes, purpose))
    throw new NotFoundException();
  const [from, to] = routes[purpose];
  const envelope = verify(input, purpose, from, to);
  if (!(await claim(envelope.nonce))) throw new UnauthorizedException();
  return sign(
    purpose + ".ack",
    to,
    from,
    await execute(envelope.body),
    digest(envelope),
  );
}
export async function lifecyclePost<T>(
  purpose: string,
  body: unknown,
): Promise<T> {
  if (!enabled() || !Object.prototype.hasOwnProperty.call(routes, purpose))
    throw new ServiceUnavailableException();
  const [from, to] = routes[purpose];
  const envelope = sign(purpose, from, to, body);
  const response = await fetch(url(to) + purpose, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new ServiceUnavailableException();
  return verify(
    await response.json(),
    purpose + ".ack",
    to,
    from,
    digest(envelope),
  ).body as T;
}
