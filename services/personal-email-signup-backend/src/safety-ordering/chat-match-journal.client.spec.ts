import { ServiceUnavailableException } from "@nestjs/common";
import { ChatMatchJournalClient } from "./chat-match-journal.client";

const validConfig = {
  get: jest.fn((key: string) =>
    key === "CHAT_MATCH_JOURNAL_URL"
      ? "http://chat.invalid"
      : key === "CHAT_MATCH_JOURNAL_KEY_ID"
        ? "test-key"
        : "x".repeat(32),
  ),
};

describe("ChatMatchJournalClient diagnostics", () => {
  afterEach(() => jest.restoreAllMocks());

  it("logs operation-correlated transport classification without request secrets", async () => {
    let diagnostic = "";
    const logger = {
      error: jest.fn((entry: string) => {
        diagnostic = entry;
      }),
      warn: jest.fn(),
    };
    const cause = Object.assign(new Error("connection reset"), {
      code: "ECONNRESET",
    });
    const fetchImpl = jest.fn(() =>
      Promise.reject(Object.assign(new TypeError("fetch failed"), { cause })),
    ) as unknown as typeof fetch;
    const client = new ChatMatchJournalClient(validConfig as never, fetchImpl);
    Object.defineProperty(client, "logger", { value: logger });

    await expect(
      client.verifyDisclosure("00000000-0000-4000-8000-000000000001"),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(diagnostic).toContain("chat_journal.transport_failure");
    expect(diagnostic).toContain("00000000-0000-4000-8000-000000000001");
    expect(diagnostic).toContain("ECONNRESET");
    expect(diagnostic).not.toContain("signature");
    expect(diagnostic).not.toContain("secret");
  });

  it("logs the downstream HTTP status without logging its response body", async () => {
    let diagnostic = "";
    const logger = {
      error: jest.fn(),
      warn: jest.fn((entry: string) => {
        diagnostic = entry;
      }),
    };
    const fetchImpl = jest.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ sensitive: "must-not-log" }), {
          status: 503,
        }),
      ),
    ) as unknown as typeof fetch;
    const client = new ChatMatchJournalClient(validConfig as never, fetchImpl);
    Object.defineProperty(client, "logger", { value: logger });

    await expect(
      client.verifyDisclosure("00000000-0000-4000-8000-000000000002"),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(diagnostic).toContain("chat_journal.http_failure");
    expect(diagnostic).toContain('"status":503');
    expect(diagnostic).not.toContain("must-not-log");
  });
});
