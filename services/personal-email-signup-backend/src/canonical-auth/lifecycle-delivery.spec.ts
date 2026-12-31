import { randomBytes } from "node:crypto";
import { digest, enabled } from "./lifecycle-transport";
import { LifecycleDelivery, validReceipt } from "./lifecycle-delivery";
import vectors from "./lifecycle-v3.vectors.json";

describe("account delivery v3", () => {
  it.each(vectors.valid.map((entry, i) => [i, entry] as const))(
    "binds published event %i to its exact acknowledgement",
    (_, entry) => {
      const event = entry.event;
      expect(digest(event)).toBe(entry.digest);
      const receipt = {
        consumer: "profile",
        subject: event.subject,
        revision: event.revision,
        eventId: event.eventId,
        digest: entry.digest,
        outcome: "applied",
        currentRevision: event.revision,
        quarantined: false,
      };
      expect(validReceipt(receipt, event)).toBe(true);
      for (const field of Object.keys(receipt))
        expect(validReceipt({ ...receipt, [field]: null }, event)).toBe(false);
      for (const invalid of vectors.invalid)
        expect(validReceipt(receipt, invalid)).toBe(false);
      expect(validReceipt({ ...receipt, extra: true }, event)).toBe(false);
    },
  );
  it("requires explicit local mode and distinct keys", () => {
    const old = process.env;
    try {
      process.env = { ...old, ACCOUNT_LIFECYCLE_V3_ENABLED: "false" };
      expect(enabled()).toBe(false);
      process.env.ACCOUNT_LIFECYCLE_V3_ENABLED = "true";
      process.env.NODE_ENV = "production";
      expect(() => enabled()).toThrow();
      process.env.NODE_ENV = "test";
      process.env.ACCOUNT_LIFECYCLE_AUTH_URL = "http://127.0.0.1:3000";
      process.env.ACCOUNT_LIFECYCLE_PROFILE_URL = "http://127.0.0.1:3001";
      process.env.ACCOUNT_LIFECYCLE_KEYS = "{}";
      expect(() => enabled()).toThrow();
      const rings = Object.fromEntries(
        ["auth", "profile", "operator", "snapshot"].map((name) => [
          name,
          {
            active: "new",
            keys: {
              new: randomBytes(32).toString("hex"),
              old: randomBytes(32).toString("hex"),
            },
          },
        ]),
      );
      process.env.ACCOUNT_LIFECYCLE_KEYS = JSON.stringify(rings);
      expect(enabled()).toBe(true);
      process.env.ACCOUNT_LIFECYCLE_KEYS = JSON.stringify({
        ...rings,
        profile: rings.auth,
      });
      expect(() => enabled()).toThrow();
    } finally {
      process.env = old;
    }
  });
});

it("rejects pending protection even when the committed state already allows storage", async () => {
  const env = process.env;
  try {
    process.env = { ...env, NODE_ENV: "test", UP43CR2_ENABLED: "true" };
    const pending = jest
      .fn()
      .mockResolvedValueOnce([{ pending: true }])
      .mockResolvedValueOnce([{ pending: false }])
      .mockResolvedValueOnce([]);
    const delivery = new LifecycleDelivery({ $queryRaw: pending } as never);
    const candidate = {
      revision: 2,
      decision: "DEACTIVATED_STORAGE_CANDIDATE",
    };
    Object.assign(delivery, {
      db: { query: () => Promise.resolve({ rows: [candidate] }) },
    });
    const request = () =>
      delivery.query("message-storage", {
        subject: "00000000-0000-4000-8000-000000000001",
      });
    for (const decision of ["DENY", candidate.decision, "DENY"])
      await expect(request()).resolves.toMatchObject({ revision: 2, decision });
  } finally {
    process.env = env;
  }
});

it("restricts the cleanup change to local lifecycle claims and retains conflict denial", async () => {
  const env = process.env;
  try {
    process.env = {
      ...env,
      NODE_ENV: "test",
      ACCOUNT_LIFECYCLE_V3_ENABLED: "true",
    };
    const query = jest
      .fn<Promise<{ rowCount: number }>, [string, string[]]>()
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockRejectedValueOnce(new Error("interrupted"));
    const delivery = new LifecycleDelivery({} as never);
    Object.assign(delivery, { db: { query } });
    const id = "00000000-0000-4000-8000-000000000001";
    delete process.env.AUTH_INDEXED_NONCES_LOCAL;
    await expect(delivery.claim(id)).resolves.toBe(true);
    const calls = query.mock.calls;
    expect(calls[0][0]).not.toContain("statement_timestamp()");
    process.env.AUTH_INDEXED_NONCES_LOCAL = "true";
    await expect(delivery.claim(id)).resolves.toBe(false);
    const [sql, values] = calls[1];
    expect(sql).toContain(
      "expires < statement_timestamp() AND expires < clock_timestamp()",
    );
    expect(sql).toContain(
      "INSERT INTO auth_lifecycle.nonce(id) VALUES($1) ON CONFLICT DO NOTHING",
    );
    expect(values).toEqual([id]);
    await expect(delivery.claim(id)).rejects.toThrow("interrupted");
    process.env.NODE_ENV = "production";
    await expect(delivery.onModuleInit()).rejects.toThrow("requires local");
    process.env.NODE_ENV = "development";
    process.env.ACCOUNT_LIFECYCLE_V3_ENABLED = "false";
    await expect(delivery.onModuleInit()).rejects.toThrow("requires local");
    expect(query).toHaveBeenCalledTimes(3);
  } finally {
    process.env = env;
  }
});
