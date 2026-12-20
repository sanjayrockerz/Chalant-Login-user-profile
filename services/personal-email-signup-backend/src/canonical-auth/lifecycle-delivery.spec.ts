import { randomBytes } from "node:crypto";
import { digest, enabled } from "./lifecycle-transport";
import { validReceipt } from "./lifecycle-delivery";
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
