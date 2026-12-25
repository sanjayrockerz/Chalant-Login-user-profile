import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { registry } from "./lifecycle-consumers";
import { canonical, digest, lifecyclePost } from "./lifecycle-transport";

const key = () => ({
  active: "v1",
  keys: { v1: randomBytes(32).toString("hex") },
});
const peer = () => ({
  origin: "http://127.0.0.1:9013",
  purposes: ["journal"],
  auth: key(),
  consumer: key(),
});
const env = process.env;
beforeEach(() => {
  process.env = {
    ...env,
    NODE_ENV: "test",
    ACCOUNT_LIFECYCLE_V3_ENABLED: "true",
    ACCOUNT_LIFECYCLE_AUTH_URL: "http://127.0.0.1:9011",
    ACCOUNT_LIFECYCLE_PROFILE_URL: "http://127.0.0.1:9012",
    ACCOUNT_LIFECYCLE_KEYS: JSON.stringify({
      auth: key(),
      profile: key(),
      operator: key(),
      snapshot: key(),
    }),
  };
  delete process.env.ACCOUNT_LIFECYCLE_CONSUMERS;
});
afterEach(() => {
  process.env = env;
  jest.restoreAllMocks();
});
it("keeps only Profile enabled unless explicitly registered", () => {
  expect([...registry().peers.keys()]).toEqual(["profile"]);
});
it("fails closed on unbound endpoints, identities, shared keys and grants", () => {
  const p = peer();
  for (const value of [
    { other: p },
    { notifications: p },
    { moderation: p },
    { chat: {} },
    { chat: { ...p, auth: p.consumer } },
    { chat: { ...p, origin: process.env.ACCOUNT_LIFECYCLE_PROFILE_URL } },
    { chat: { ...p, origin: "https://example.invalid" } },
    { chat: { ...p, purposes: ["message-storage"] } },
    { chat: { ...p, purposes: ["snapshot"] } },
    { chat: { ...p, consumer: undefined } },
    {
      chat: p,
      matching: { ...peer(), origin: "http://127.0.0.1:9014", auth: p.auth },
    },
  ]) {
    process.env.ACCOUNT_LIFECYCLE_CONSUMERS = JSON.stringify(value);
    expect(registry).toThrow();
  }
});
it.each(["missing", "signature", "request", "recipient", "expired", "valid"])(
  "checks HTTP 200 response %s",
  async (mode) => {
    const p = peer();
    process.env.ACCOUNT_LIFECYCLE_CONSUMERS = JSON.stringify({ chat: p });
    jest.spyOn(global, "fetch").mockImplementation((_url, options) => {
      const fields = {
        v: 3,
        purpose: "deliver.ack",
        from: mode === "recipient" ? "matching" : "chat",
        to: "auth",
        kid: "v1",
        time: Date.now() - (mode === "expired" ? 60000 : 0),
        nonce: randomUUID(),
        request:
          mode === "request"
            ? "wrong"
            : digest(JSON.parse(options?.body as string)),
        body: { ok: true },
      };
      const mac = createHmac(
        "sha256",
        Buffer.from(
          mode === "signature" ? p.auth.keys.v1 : p.consumer.keys.v1,
          "hex",
        ),
      )
        .update("POST.lifecycle.v3." + canonical(fields))
        .digest("hex");
      // Keep parsed objects in the Jest realm, as required by canonical().
      const response = new Response();
      const payload = mode === "missing" ? {} : { ...fields, mac };
      jest.spyOn(response, "json").mockResolvedValue(payload);
      return Promise.resolve(response);
    });
    const result = lifecyclePost("deliver", {}, "chat");
    if (mode === "valid") await expect(result).resolves.toEqual({ ok: true });
    else await expect(result).rejects.toThrow();
  },
);
