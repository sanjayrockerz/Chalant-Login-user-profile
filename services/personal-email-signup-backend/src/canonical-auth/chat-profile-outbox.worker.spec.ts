import { MetricsService } from "../metrics/metrics.service";
import { claimOutboxEvent } from "./claim-outbox-event";
jest.mock("./claim-outbox-event", () => ({
  ...jest.requireActual<typeof import("./claim-outbox-event")>(
    "./claim-outbox-event",
  ),
  claimOutboxEvent: jest.fn(),
}));
const claim = jest.mocked(claimOutboxEvent);
import { createHmac } from "crypto";
import { EventEmitter } from "node:events";
import * as https from "node:https";
import { PassThrough } from "node:stream";
jest.mock("node:https", () => ({ request: jest.fn() }));
import { ChatProfileOutboxWorker } from "./chat-profile-outbox.worker";
import { PrismaService } from "../../prisma/prisma.module";

describe("ChatProfileOutboxWorker", () => {
  const event = {
    id: "00000000-0000-4000-8000-000000000002",
    eventType: "chat.profile.provision.v1",
    payload: { authUserId: "00000000-0000-4000-8000-000000000001" },
    attempts: 1,
  };
  const config: { get: jest.Mock<string | undefined, [string]> } = {
    get: jest.fn((key: string): string | undefined => {
      if (key === "CHAT_PROFILE_PROVISIONING_URL")
        return "https://chat.example.test/api/v1/internal/v1/chat-profile-provisioning";
      if (key === "CHAT_PROFILE_PROVISIONING_HMAC_SECRET")
        return "a-secret-that-is-long-enough-for-testing";
      return undefined;
    }),
  };
  let prisma: {
    outboxEvent: {
      updateMany: jest.MockedFunction<
        (args: {
          data?: Record<string, unknown>;
          where?: Record<string, unknown>;
        }) => Promise<{ count: number }>
      >;
    };
  };
  let worker: ChatProfileOutboxWorker;
  let nextStatus: number | undefined;
  let nextBody = JSON.stringify({ accepted: true });
  let pendingResponses: Array<(statusCode: number) => void>;
  let requests: Array<{
    url: URL;
    options: https.RequestOptions;
    body: string;
  }>;
  let statusByPath: Record<string, number>;

  beforeEach(() => {
    jest.restoreAllMocks();
    claim.mockReset().mockResolvedValue(event);
    nextStatus = 202;
    nextBody = JSON.stringify({ accepted: true });
    pendingResponses = [];
    requests = [];
    statusByPath = {};
    (https.request as jest.Mock).mockReset().mockImplementation(((
      url: URL,
      options: https.RequestOptions,
      callback: (
        response: NodeJS.ReadableStream & { statusCode?: number },
      ) => void,
    ) => {
      const request = new EventEmitter() as EventEmitter & {
        end: (body: string) => void;
        destroy: (error: Error) => void;
      };
      request.end = (body: string) => {
        requests.push({ url, options, body });
        const respond = (statusCode: number) => {
          const response = new PassThrough() as PassThrough & {
            statusCode?: number;
          };
          response.statusCode = statusByPath[url.pathname] ?? statusCode;
          callback(response);
          response.end(nextBody);
        };
        if (nextStatus === undefined) pendingResponses.push(respond);
        else respond(nextStatus);
      };
      request.destroy = (error: Error) => {
        queueMicrotask(() => request.emit("error", error));
      };
      return request as unknown as ReturnType<typeof https.request>;
    }) as typeof https.request);
    config.get.mockImplementation((key: string): string | undefined => {
      if (key === "CHAT_PROFILE_PROVISIONING_URL")
        return "https://chat.example.test/api/v1/internal/v1/chat-profile-provisioning";
      if (key === "CHAT_PROFILE_PROVISIONING_HMAC_SECRET")
        return "a-secret-that-is-long-enough-for-testing";
      return undefined;
    });
    prisma = {
      outboxEvent: {
        updateMany: jest
          .fn<
            Promise<{ count: number }>,
            [
              {
                data?: Record<string, unknown>;
                where?: Record<string, unknown>;
              },
            ]
          >()
          .mockResolvedValue({ count: 1 }),
      },
    };
    worker = new ChatProfileOutboxWorker(
      prisma as unknown as PrismaService,
      prisma as never,
      config as never,
    );
  });

  it("only marks delivery complete after the Chat endpoint accepts the event", async () => {
    await worker.deliverOne();

    const request = requests[0];
    expect(request?.url.href).toBe(
      "https://chat.example.test/api/v1/internal/v1/chat-profile-provisioning",
    );
    expect(request?.options.method).toBe("POST");
    expect(request?.options.agent).toBe(false);
    const requestHeaders = request?.options.headers as Record<string, string>;
    expect(requestHeaders.connection).toBe("close");
    expect(request?.body).toContain(event.payload.authUserId);
    const headers = requestHeaders;
    const timestamp = headers["x-chat-event-timestamp"];
    const body = request?.body;
    expect(typeof body).toBe("string");
    if (typeof body !== "string") throw new Error("Request body must be text");
    const expectedSignature = createHmac(
      "sha256",
      "a-secret-that-is-long-enough-for-testing",
    )
      .update(`${timestamp}.${body}`)
      .digest("hex");
    expect(headers["x-chat-event-signature"]).toBe(expectedSignature);
    const successfulUpdate =
      prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
    expect(successfulUpdate?.data?.deliveredAt).toBeInstanceOf(Date);
  });

  it.each([
    [
      "an explicit negative response without a receipt",
      '{"accepted":false}',
      "Chat superseded-event receipt binding is invalid",
    ],
    ["an empty response", "", "Chat acknowledgement is invalid"],
    ["a malformed response", "not-json", "Chat acknowledgement is invalid"],
    [
      "an unrelated success body",
      '{"status":"ok"}',
      "Chat acknowledgement is invalid",
    ],
    [
      "a contradictory applied envelope",
      '{"accepted":true,"stale":false}',
      "Chat acknowledgement is invalid",
    ],
  ])("does not acknowledge Chat 2xx with %s", async (_label, body, error) => {
    nextBody = body;

    await worker.deliverOne();

    const retry = prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
    expect(retry?.data?.deliveredAt).toBeUndefined();
    expect(retry?.data?.terminalAt).toBeUndefined();
    expect(retry?.data?.deliveryOutcome).toBeUndefined();
    expect(retry?.data?.nextAttemptAt).toBeInstanceOf(Date);
    expect(retry?.data?.lastError).toBe(error);
  });

  it("keeps failed delivery pending and schedules a retry", async () => {
    nextStatus = 503;

    await worker.deliverOne();

    const failedUpdate = prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
    expect(failedUpdate?.data?.nextAttemptAt).toBeInstanceOf(Date);
    expect(failedUpdate?.data?.lastError).toBe("Chat returned HTTP 503");
    expect(failedUpdate?.data?.claimToken).toBeNull();
  });

  it("accepts only an exact Chat-signed deletion supersession receipt", async () => {
    const operationId = "00000000-0000-4000-8000-000000000030";
    const requestHash = "c".repeat(64);
    const fenceReceiptHash = "d".repeat(64);
    const signature = createHmac(
      "sha256",
      "a-secret-that-is-long-enough-for-testing",
    )
      .update(
        `chat-outbox.superseded.v1|${event.id}|${event.eventType}|${event.payload.authUserId}|${operationId}|3|${requestHash}|${fenceReceiptHash}`,
      )
      .digest("hex");
    nextBody = JSON.stringify({
      accepted: false,
      terminalReceipt: {
        eventId: event.id,
        eventType: event.eventType,
        subject: event.payload.authUserId,
        outcome: "SUPERSEDED_BY_DELETION",
        operationId,
        lifecycleRevision: "3",
        fenceRequestHash: requestHash,
        fenceReceiptHash,
        signature,
      },
    });

    await worker.deliverOne();

    const update = prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
    expect(update?.data?.deliveryOutcome).toBe("SUPERSEDED_BY_DELETION");
    expect(update?.data?.terminalAt).toBeInstanceOf(Date);
    expect(update?.data?.deliveredAt).toBeUndefined();
  });

  it("does not terminalize a mismatched Chat deletion receipt", async () => {
    nextBody = JSON.stringify({
      accepted: false,
      terminalReceipt: {
        eventId: "00000000-0000-4000-8000-000000000099",
        eventType: event.eventType,
        subject: event.payload.authUserId,
        outcome: "SUPERSEDED_BY_DELETION",
        operationId: "00000000-0000-4000-8000-000000000030",
        lifecycleRevision: "3",
        fenceRequestHash: "a".repeat(64),
        fenceReceiptHash: "b".repeat(64),
        signature: "0".repeat(64),
      },
    });

    await worker.deliverOne();

    const retry = prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
    expect(retry?.data?.nextAttemptAt).toBeInstanceOf(Date);
    expect(retry?.data?.deliveryOutcome).toBeUndefined();
    expect(retry?.data?.terminalAt).toBeUndefined();
    expect(retry?.data?.lastError).toBe(
      "Chat superseded-event receipt binding is invalid",
    );
  });

  it("rejects a signed supersession receipt without a string subject", async () => {
    const eventWithoutSubject = { ...event, payload: {} };
    claim.mockResolvedValue(eventWithoutSubject);
    const operationId = "00000000-0000-4000-8000-000000000031";
    const requestHash = "e".repeat(64);
    const fenceReceiptHash = "f".repeat(64);
    const signature = createHmac(
      "sha256",
      "a-secret-that-is-long-enough-for-testing",
    )
      .update(
        `chat-outbox.superseded.v1|${event.id}|${event.eventType}|undefined|${operationId}|3|${requestHash}|${fenceReceiptHash}`,
      )
      .digest("hex");
    nextBody = JSON.stringify({
      accepted: false,
      terminalReceipt: {
        eventId: event.id,
        eventType: event.eventType,
        outcome: "SUPERSEDED_BY_DELETION",
        operationId,
        lifecycleRevision: "3",
        fenceRequestHash: requestHash,
        fenceReceiptHash,
        signature,
      },
    });

    await worker.deliverOne();

    const retry = prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
    expect(retry?.data?.deliveryOutcome).toBeUndefined();
    expect(retry?.data?.terminalAt).toBeUndefined();
    expect(retry?.data?.nextAttemptAt).toBeInstanceOf(Date);
    expect(retry?.data?.lastError).toBe(
      "Chat superseded-event receipt binding is invalid",
    );
  });

  it("isolates a rejected Chat lane from Chat lifecycle and Realtime delivery", async () => {
    const provision = { ...event, id: "00000000-0000-4000-8000-000000000010" };
    const chatLifecycle = {
      ...event,
      id: "00000000-0000-4000-8000-000000000011",
      eventType: "chat.account.lifecycle.v1",
      payload: {
        authUserId: "00000000-0000-4000-8000-000000000021",
        accountStatus: "SUSPENDED",
        version: 2,
      },
    };
    const authLifecycle = {
      ...event,
      id: "00000000-0000-4000-8000-000000000012",
      eventType: "auth.lifecycle.v1",
      payload: {
        eventId: "00000000-0000-4000-8000-000000000012",
        eventType: "auth.lifecycle.v1",
        version: 1,
        subject: "00000000-0000-4000-8000-000000000022",
        action: "SESSION_REVOKED",
        scope: "SESSION",
        sessionId: "00000000-0000-4000-8000-000000000023",
        occurredAt: new Date().toISOString(),
      },
    };
    const byType = new Map<string, typeof event>();
    byType.set(provision.eventType, provision);
    byType.set(
      chatLifecycle.eventType,
      chatLifecycle as unknown as typeof event,
    );
    byType.set(
      authLifecycle.eventType,
      authLifecycle as unknown as typeof event,
    );
    config.get.mockImplementation(
      (key: string) =>
        ({
          CHAT_PROFILE_PROVISIONING_URL: "https://chat.example.test/profile",
          CHAT_ACCOUNT_LIFECYCLE_URL: "https://chat.example.test/lifecycle",
          AUTH_LIFECYCLE_URL: "https://realtime.example.test/lifecycle",
          CHAT_PROFILE_PROVISIONING_HMAC_SECRET:
            "a-secret-that-is-long-enough-for-testing",
          AUTH_LIFECYCLE_HMAC_SECRET:
            "a-dedicated-auth-lifecycle-secret-of-32-bytes",
        })[key],
    );
    claim.mockImplementation((_db, eventType) => {
      return Promise.resolve((byType.get(eventType ?? "") ?? null) as never);
    });
    statusByPath["/profile"] = 401;

    await worker.deliverOne();

    expect(requests.map(({ url }) => url.pathname).sort()).toEqual([
      "/lifecycle",
      "/lifecycle",
      "/profile",
    ]);
    const completed = prisma.outboxEvent.updateMany.mock.calls
      .map(([call]) => call)
      .filter((call) => call.data?.deliveredAt instanceof Date)
      .map((call) => (call.where as { id: string }).id);
    expect(completed).toEqual(
      expect.arrayContaining([chatLifecycle.id, authLifecycle.id]),
    );
    const rejected = prisma.outboxEvent.updateMany.mock.calls.find(
      ([call]) =>
        (call.where as { id?: string })?.id === provision.id &&
        call.data?.nextAttemptAt,
    );
    expect(rejected?.[0].data?.deliveryOutcome).toBeUndefined();
    expect(rejected?.[0].data?.lastError).toBe("Chat returned HTTP 401");
  });

  it("coalesces blocked metrics without stopping delivery and resumes after failure", async () => {
    let start!: () => void;
    let fail!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const groupBy = jest
      .fn<Promise<never[]>, []>()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = () => reject(new Error("sample unavailable"));
            start();
          }),
      )
      .mockResolvedValue([]);
    Object.assign(prisma.outboxEvent, { groupBy });
    const metrics = new MetricsService();
    const sample = jest.spyOn(metrics.authOutboxOldestPendingAgeSeconds, "set");
    const monitored = new ChatProfileOutboxWorker(
      prisma as unknown as PrismaService,
      prisma as never,
      config as never,
      metrics,
    );
    const first = monitored.deliverOne();
    await started;
    for (let i = 0; i < 4; i++) await monitored.deliverOne();
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(5);
    fail();
    await first;
    await monitored.deliverOne();
    expect(groupBy).toHaveBeenCalledTimes(2);
    expect(sample).toHaveBeenCalled();
    await monitored.onModuleDestroy();
    await monitored.deliverOne();
    expect(groupBy).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(6);
  });

  it("waits for an active delivery to persist its acknowledgement during shutdown", async () => {
    nextStatus = undefined;

    const delivery = worker.deliverOne();
    for (let attempt = 0; attempt < 10 && requests.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(requests).toHaveLength(1);

    let shutdownComplete = false;
    const shutdown = worker.onModuleDestroy().then(() => {
      shutdownComplete = true;
    });
    await Promise.resolve();
    expect(shutdownComplete).toBe(false);

    pendingResponses[0]?.(202);
    await Promise.all([delivery, shutdown]);

    expect(shutdownComplete).toBe(true);
    expect(
      prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0].data?.deliveredAt,
    ).toBeInstanceOf(Date);
  });

  it("routes lifecycle events to the lifecycle endpoint with their event type", async () => {
    const lifecycleEvent = {
      ...event,
      eventType: "chat.account.lifecycle.v1",
      payload: {
        authUserId: "00000000-0000-4000-8000-000000000001",
        accountStatus: "SUSPENDED",
        version: 2,
      },
    };
    config.get.mockImplementation((key: string) => {
      if (key === "CHAT_PROFILE_PROVISIONING_URL")
        return "https://chat.example.test/profile";
      if (key === "CHAT_ACCOUNT_LIFECYCLE_URL")
        return "https://chat.example.test/lifecycle";
      if (key === "CHAT_PROFILE_PROVISIONING_HMAC_SECRET")
        return "a-secret-that-is-long-enough-for-testing";
      return undefined;
    });
    claim.mockImplementation((_db, eventType) =>
      Promise.resolve(
        eventType === lifecycleEvent.eventType
          ? lifecycleEvent
          : (null as never),
      ),
    );
    await worker.deliverOne();

    expect(requests[0]?.url).toEqual(
      new URL("https://chat.example.test/lifecycle"),
    );
    expect(requests[0]?.body).toContain(
      '"eventType":"chat.account.lifecycle.v1"',
    );
    const requestedTypes = claim.mock.calls.map(([, type]) => type);
    expect(requestedTypes).toContain("chat.account.lifecycle.v1");
  });

  it("does not let an unconfigured lifecycle endpoint block signup delivery", async () => {
    claim.mockResolvedValue(undefined);

    await worker.deliverOne();

    expect(claim.mock.calls[0]?.[1]).toBe("chat.profile.provision.v1");
  });

  it("delivers the versioned Auth envelope over a separately signed HTTPS route", async () => {
    const payload = {
      eventId: event.id,
      eventType: "auth.lifecycle.v1",
      version: 1,
      subject: "00000000-0000-4000-8000-000000000001",
      action: "SESSION_REVOKED",
      scope: "SESSION",
      sessionId: "00000000-0000-4000-8000-000000000003",
      occurredAt: "2026-11-17T12:00:00.000Z",
    };
    config.get.mockImplementation((key: string) => {
      if (key === "AUTH_LIFECYCLE_URL")
        return "https://community.example.test/internal/auth-lifecycle";
      if (key === "AUTH_LIFECYCLE_HMAC_SECRET")
        return "a-dedicated-auth-lifecycle-secret-of-32-bytes";
      return undefined;
    });
    claim.mockResolvedValue({
      ...event,
      eventType: "auth.lifecycle.v1",
      payload,
    });
    await worker.deliverOne();

    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.url).toEqual(
      new URL("https://community.example.test/internal/auth-lifecycle"),
    );
    expect(request?.body).toBe(JSON.stringify(payload));
    expect(request?.options.agent).toBe(false);
    const headers = request?.options.headers as Record<string, string>;
    const timestamp = headers["x-auth-lifecycle-timestamp"];
    expect(headers["x-auth-lifecycle-event-id"]).toBe(payload.eventId);
    expect(headers["x-chat-event-signature"]).toBeUndefined();
    expect(headers["x-auth-lifecycle-signature"]).toBe(
      createHmac("sha256", "a-dedicated-auth-lifecycle-secret-of-32-bytes")
        .update(`${timestamp}.${JSON.stringify(payload)}`)
        .digest("hex"),
    );
    expect(claim.mock.calls[0]?.[1]).toBe("auth.lifecycle.v1");
    expect(
      prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0].data?.deliveredAt,
    ).toBeInstanceOf(Date);
  });

  it.each([
    "",
    '{"accepted":false}',
    '{"status":"ok"}',
    '{"accepted":true,"stale":true}',
  ])(
    "keeps Auth lifecycle delivery pending when Realtime ingress returns %p",
    async (responseBody) => {
      nextBody = responseBody;
      const payload = {
        eventId: event.id,
        eventType: "auth.lifecycle.v1",
        version: 1,
        subject: "00000000-0000-4000-8000-000000000001",
        action: "SESSION_REVOKED",
        scope: "SESSION",
        sessionId: "00000000-0000-4000-8000-000000000003",
        occurredAt: "2026-11-17T12:00:00.000Z",
      };
      config.get.mockImplementation((key: string) => {
        if (key === "AUTH_LIFECYCLE_URL")
          return "https://community.example.test/internal/auth-lifecycle";
        if (key === "AUTH_LIFECYCLE_HMAC_SECRET")
          return "a-dedicated-auth-lifecycle-secret-of-32-bytes";
        return undefined;
      });
      claim.mockResolvedValue({
        ...event,
        eventType: "auth.lifecycle.v1",
        payload,
      });

      await worker.deliverOne();

      const retry = prisma.outboxEvent.updateMany.mock.calls.at(-1)?.[0];
      expect(retry?.data?.deliveredAt).toBeUndefined();
      expect(retry?.data?.deliveryOutcome).toBeUndefined();
      expect(retry?.data?.nextAttemptAt).toBeInstanceOf(Date);
      expect(retry?.data?.lastError).toBe(
        "Realtime acknowledgement is invalid",
      );
    },
  );

  it("persists only an authenticated exact-revision Profile cleanup receipt", async () => {
    const secret = "profile-deletion-secret-with-at-least-32-characters";
    const payload = {
      eventType: "auth.account.deletion.cleanup.v1",
      operationId: "00000000-0000-4000-8000-000000000004",
      subject: "00000000-0000-4000-8000-000000000005",
      requestHash: "b".repeat(64),
      lifecycleRevision: "23",
    };
    const receipt = {
      ...payload,
      state: "CLEANUP_COMPLETED",
      receiptHash: createHmac("sha256", secret)
        .update(
          `receipt.cleanup.${payload.operationId}.${payload.subject}.23.${payload.requestHash}.CLEANUP_COMPLETED`,
        )
        .digest("hex"),
      resultMetadata: {},
    };
    nextBody = JSON.stringify(receipt);
    config.get.mockImplementation((key: string) => {
      if (key === "PROFILE_ACCOUNT_DELETION_CLEANUP_URL")
        return "https://profile.example.test/api/v1/internal/v1/account-deletion/cleanup";
      if (key === "PROFILE_ACCOUNT_DELETION_HMAC_SECRET") return secret;
      return undefined;
    });
    const cleanupEvent = {
      ...event,
      eventType: "auth.account.deletion.cleanup.v1",
      payload,
    };
    claim.mockResolvedValue(cleanupEvent);
    const operationUpdate = jest.fn<
      Promise<unknown>,
      [Record<string, unknown>]
    >();
    const transactionClient = {
      safetyOperation: {
        findUnique: jest.fn().mockResolvedValue({
          requestMetadata: {
            purpose: "ACCOUNT_DELETION_V1",
            phase: "CLEANUP_IN_PROGRESS",
            lifecycleRevision: "23",
          },
        }),
        update: operationUpdate,
      },
      outboxEvent: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(transactionClient),
    );
    Object.assign(prisma, { $transaction: transaction });
    await worker.deliverOne();
    expect(requests[0]?.url.href).toBe(
      "https://profile.example.test/api/v1/internal/v1/account-deletion/cleanup",
    );
    const updateCall = operationUpdate.mock.calls[0]?.[0];
    expect(updateCall?.where).toEqual({ id: payload.operationId });
    const updateData = updateCall?.data as {
      requestMetadata?: Record<string, unknown>;
    };
    expect(updateData.requestMetadata).toMatchObject({
      phase: "CLEANUP_IN_PROGRESS",
      profileCleanupState: "CLEANUP_COMPLETED",
      profileCleanupReceipt: receipt,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("waits for backlog measurement at shutdown and records bounded claim labels", async () => {
    let release!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const groupBy = jest.fn(
      () =>
        new Promise<never[]>((resolve) => {
          release = () => resolve([]);
          started();
        }),
    );
    Object.assign(prisma.outboxEvent, { groupBy });
    const metrics = new MetricsService();
    const observed = new ChatProfileOutboxWorker(
      prisma as unknown as PrismaService,
      prisma as never,
      config as never,
      metrics,
    );
    claim.mockResolvedValue(undefined);
    const poll = observed.deliverOne();
    await reading;
    let closed = false;
    const shutdown = observed.onModuleDestroy().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await Promise.all([shutdown, poll]);
    await observed.deliverOne();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(await metrics.getMetrics()).toContain(
      'auth_outbox_claim_duration_seconds_count{event_type="chat.profile.provision.v1"} 1',
    );
  });
});
