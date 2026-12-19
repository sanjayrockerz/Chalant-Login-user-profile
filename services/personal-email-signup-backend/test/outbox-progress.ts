import { Prisma } from "@prisma/client";
import { outboxClaimQuery } from "../src/canonical-auth/claim-outbox-event";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PrismaService } from "../prisma/prisma.module";
import { ChatProfileOutboxWorker } from "../src/canonical-auth/chat-profile-outbox.worker";

// Called only by the run-owned PostgreSQL + loopback TLS integration suite.
// Polls are driven directly to measure worker service time, excluding the 5s timer.
export async function measureOutboxProgress(
  db: PrismaService,
  worker: ChatProfileOutboxWorker,
  requests: () => number,
) {
  const base = Date.now() - 60_000;
  const makeEvent = (ordinal: number, subject = randomUUID()) => ({
    id: randomUUID(),
    eventType: "chat.account.lifecycle.v1",
    aggregateId: subject,
    createdAt: new Date(base + ordinal),
    nextAttemptAt: new Date(base),
    payload: { authUserId: subject, accountStatus: "SUSPENDED", version: 2 },
  });
  const rows = Array.from({ length: 72 }, (_, i) => makeEvent(i));
  const predecessor = {
    ...makeEvent(80),
    eventType: "chat.profile.provision.v1",
    nextAttemptAt: new Date(Date.now() + 600_000),
  };
  const dependent = makeEvent(81, predecessor.aggregateId);
  const independent = Array.from({ length: 8 }, (_, i) => makeEvent(82 + i));
  const ids = [...rows, predecessor, dependent, ...independent].map(
    (r) => r.id,
  );
  const countDelivered = (events: typeof rows) =>
    db.outboxEvent.count({
      where: {
        id: { in: events.map((row) => row.id) },
        deliveryOutcome: "APPLIED",
        deliveredAt: { not: null },
      },
    });
  try {
    await db.outboxEvent.createMany({ data: rows });
    const startRequests = requests();
    const latenciesMs: number[] = [];
    const rssBytes: number[] = [];
    const startCpu = process.cpuUsage();
    const start = performance.now();
    for (let n = 0; n < 60; n++) {
      const t = performance.now();
      await worker.deliverOne();
      latenciesMs.push(performance.now() - t);
      rssBytes.push(process.memoryUsage.rss());
    }
    const wallMs = performance.now() - start;
    const cpu = process.cpuUsage(startCpu);
    const timed = {
      latenciesMs,
      rssBytes,
      wallMs,
      cpu,
      downstreamCalls: requests() - startRequests,
      applied: await countDelivered(rows),
    };
    // Instrument separately. Includes client/pool/network overhead, never records parameters.
    let profiling = true;
    const operations: Record<string, { count: number; elapsedMs: number }> = {};
    db.$use(async (params, next) => {
      if (!profiling) return next(params) as Promise<unknown>;
      const started = performance.now();
      try {
        return (await next(params)) as unknown;
      } finally {
        const entry = (operations[params.action] ??= {
          count: 0,
          elapsedMs: 0,
        });
        entry.count++;
        entry.elapsedMs += performance.now() - started;
      }
    });
    for (let i = 0; i < 12; i++) await worker.deliverOne();
    profiling = false;
    const totalApplied = await countDelivered(rows);
    await db.outboxEvent.createMany({
      data: [predecessor, dependent, ...independent],
    });
    // Plan only. EXPLAIN without ANALYZE cannot consume a claim.
    const plan = await db.$queryRaw<Array<{ "QUERY PLAN": string }>>(
      Prisma.sql`EXPLAIN ${outboxClaimQuery(dependent.eventType, new Date(), 60000, randomUUID())}`,
    );
    const planNodes = plan
      .map((row) => row["QUERY PLAN"].split("  (cost=")[0].trim())
      .filter((line) => !line.includes(":") && !line.includes("'"));
    const calls = requests();
    const blockedStart = performance.now();
    for (let n = 0; n < 8; n++) await worker.deliverOne();
    const blockedWallMs = performance.now() - blockedStart;
    const blocked = {
      polls: 8,
      wallMs: blockedWallMs,
      calls: requests() - calls,
      independentApplied: await countDelivered(independent),
      untouched: await db.outboxEvent.count({
        where: {
          id: { in: [predecessor.id, dependent.id] },
          attempts: 0,
          claimedAt: null,
          deliveredAt: null,
        },
      }),
    };
    return {
      timed,
      profile: { polls: 12, operations },
      planNodes,
      totalApplied,
      blocked,
    };
  } finally {
    await db.outboxEvent.deleteMany({ where: { id: { in: ids } } });
  }
}
