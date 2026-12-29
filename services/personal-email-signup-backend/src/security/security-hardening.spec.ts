import { accountInputs } from "./password-policy/account-inputs";
import { HtmlSanitizerService } from "./html-sanitizer.service";
import { RateLimiterService } from "../rate_limiter/rate_limiter.service";

describe("Security Hardening", () => {
  it("scores email aliases without needing a stored profile", () => {
    expect(accountInputs("name+tag@example.com")).toEqual([
      "name+tag@example.com", "name+tag", "name",
    ]);
    expect(accountInputs("name@example.com", " orchid ")).toEqual([
      "name@example.com", "name", "orchid",
    ]);
  });

  it("strips scripts from untrusted text", () => {
    const text = new HtmlSanitizerService().sanitizeToText(
      "<script>alert('x')</script>they/them",
    );
    expect(text).toBe("they/them");
  });

  describe("Rate-limit stress tests", () => {
    it("blocks requests that exceed configured thresholds", async () => {
      class RedisStub {
        private counts = new Map<string, number>();

        async checkRateLimit(
          key: string,
          limit: number,
          windowSeconds: number,
        ) {
          const count = (this.counts.get(key) ?? 0) + 1;
          this.counts.set(key, count);
          return {
            allowed: count <= limit,
            remaining: Math.max(limit - count, 0),
            resetTime: Date.now() + windowSeconds * 1000,
          };
        }

        async incrementWindow() {
          return { count: 1, ttlSeconds: 60 };
        }
      }

      const redisStub = new RedisStub();
      const service = new RateLimiterService(redisStub as unknown as any);

      const limit = 3;
      const windowSeconds = 60;
      const results: Array<{ allowed: boolean }> = [];

      for (let i = 0; i < 5; i += 1) {
        const result = await service.checkAndIncrement(
          "ip",
          "client",
          limit,
          windowSeconds,
        );
        results.push(result);
      }

      const blocked = results.filter((result) => !result.allowed);
      expect(blocked.length).toBeGreaterThan(0);
    });
  });
});
