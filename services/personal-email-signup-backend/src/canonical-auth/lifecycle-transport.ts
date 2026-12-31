import { registry, Consumer, Ring } from "./lifecycle-consumers";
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
  "message-storage": ["messaging", "auth"],
  current: ["profile", "auth"],
  reconcile: ["operator", "profile"],
  snapshot: ["operator", "auth"],
};
export function localAuthReads() {
  const value = process.env.AUTH_LOCAL_READS_V2;
  if (value === undefined || value === "false") return false;
  if (
    value !== "true" ||
    process.env.ACCOUNT_LIFECYCLE_V3_ENABLED !== "true" ||
    !["test", "development"].includes(process.env.NODE_ENV || "")
  )
    throw Error("AUTH_LOCAL_READS_V2 requires local lifecycle v3");
  return true;
}

function activeRegistry() {
  const flag = process.env.ACCOUNT_LIFECYCLE_V3_ENABLED;
  if (!flag || flag === "false") return;
  if (
    flag !== "true" ||
    !["test", "development"].includes(process.env.NODE_ENV || "")
  )
    throw Error("Invalid lifecycle environment");
  return registry();
}
export function enabled() {
  return !!activeRegistry();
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
function signature(data: Omit<Envelope, "mac">, ring: Ring) {
  const keys = ring[data.from].keys;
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
  ring: Ring = registry().legacy,
): Envelope {
  const fields = {
    v: 3 as const,
    purpose,
    from,
    to,
    kid: ring[from].active,
    time: Date.now(),
    nonce: randomUUID(),
    request,
    body,
  };
  return { ...fields, mac: signature(fields, ring) };
}
function verify(
  input: unknown,
  purpose: string,
  from: string,
  to: string,
  request: string | null = null,
  ring: Ring = registry().legacy,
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
      timingSafeEqual(Buffer.from(mac), Buffer.from(signature(fields, ring)))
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
  execute: (body: unknown, verifiedSender: string) => Promise<unknown>,
) {
  // Validate once per incoming envelope. Never reuse keys across requests.
  const active = activeRegistry();
  if (!active || !Object.prototype.hasOwnProperty.call(routes, purpose))
    throw new NotFoundException();
  const [principal, to] = routes[purpose];
  let from = principal;
  const config = localAuthReads() ? active : registry();
  let ring = config.legacy;
  if (
    purpose === "current" ||
    purpose === "journal" ||
    purpose === "message-storage"
  ) {
    const sender = (input as Partial<Envelope> | null)?.from;
    const peer = config.peers.get(sender as Consumer);
    if (!sender || !peer?.purposes.includes(purpose))
      throw new UnauthorizedException();
    from = sender;
    ring = peer.ring;
  }
  const envelope = verify(input, purpose, from, to, null, ring);
  if (!(await claim(envelope.nonce))) throw new UnauthorizedException();
  return sign(
    purpose + ".ack",
    to,
    from,
    await execute(envelope.body, envelope.from),
    digest(envelope),
    ring,
  );
}
export async function lifecyclePost<T>(
  purpose: string,
  body: unknown,
  consumer: Consumer = "profile",
): Promise<T> {
  if (!enabled() || !Object.prototype.hasOwnProperty.call(routes, purpose))
    throw new ServiceUnavailableException();
  const config = registry();
  const peer = config.peers.get(consumer);
  if (
    !peer ||
    purpose === "message-storage" ||
    (purpose !== "deliver" && consumer !== "profile")
  )
    throw new ServiceUnavailableException();
  const [from, to] =
    purpose === "deliver" ? ["auth", consumer] : routes[purpose];
  const envelope = sign(purpose, from, to, body, null, peer.ring);
  const base = to === "auth" ? config.auth : peer.base;
  const response = await fetch(
    base + "/internal/account-lifecycle/v3/" + purpose,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    },
  );
  if (!response.ok) throw new ServiceUnavailableException();
  return verify(
    await response.json(),
    purpose + ".ack",
    to,
    from,
    digest(envelope),
    peer.ring,
  ).body as T;
}
