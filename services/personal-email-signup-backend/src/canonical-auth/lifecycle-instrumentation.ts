import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  PerformanceObserver,
  monitorEventLoopDelay,
  performance,
} from "node:perf_hooks";

const BOUNDS_MS = [
  0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 200, 500, 1000, 2000,
] as const;
const STAGES = [
  "request_acceptance",
  "nonce_claim",
  "auth_eligibility_database",
  "outbox_claim_query_elapsed",
  "delivery_preparation",
  "signed_http_delivery",
  "receipt_validation",
  "acknowledgment_settlement",
  "worker_scheduling_delay",
  "worker_drain_total",
] as const;
type Stage = (typeof STAGES)[number];
function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}
type Histogram = {
  count: number;
  sumMs: number;
  minMs: number | null;
  maxMs: number | null;
  buckets: number[];
};
const histogram = (): Histogram => ({
  count: 0,
  sumMs: 0,
  minMs: null,
  maxMs: null,
  buckets: new Array<number>(BOUNDS_MS.length + 1).fill(0),
});

function observe(target: Histogram, value: number): void {
  const duration = Number.isFinite(value) ? Math.max(0, value) : 0;
  target.count++;
  target.sumMs += duration;
  target.minMs =
    target.minMs === null ? duration : Math.min(target.minMs, duration);
  target.maxMs =
    target.maxMs === null ? duration : Math.max(target.maxMs, duration);
  const bucket = BOUNDS_MS.findIndex((bound) => duration <= bound);
  target.buckets[bucket < 0 ? BOUNDS_MS.length : bucket]++;
}

function snapshotHistogram(value: Histogram) {
  let cumulative = 0;
  const buckets: Array<{ le_ms: number | string; count: number }> =
    BOUNDS_MS.map((bound, index) => {
      cumulative += value.buckets[index];
      return { le_ms: bound, count: cumulative };
    });
  buckets.push({ le_ms: "+Inf", count: value.count });
  return {
    count: value.count,
    sum_ms: Number(value.sumMs.toFixed(3)),
    min_ms: value.minMs,
    max_ms: value.maxMs,
    buckets,
  };
}

/** Opt-in, fixed-cardinality lifecycle and process telemetry. Values never include account identifiers. */
export class AuthLifecycleInstrumentation {
  readonly enabled =
    process.env.UP42B_INSTRUMENTATION_ENABLED === "true" &&
    process.env.NODE_ENV !== "production";
  private readonly metrics = new Map<
    Stage,
    { timings: Histogram; errors: number }
  >(STAGES.map((name) => [name, { timings: histogram(), errors: 0 }]));
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 20 });
  private readonly samples: Record<string, unknown>[] = [];
  private readonly file = process.env.UP42B_INSTRUMENTATION_FILE;
  private readonly interval: NodeJS.Timeout | undefined;
  private readonly gc: PerformanceObserver | undefined;
  private lastCpu = process.cpuUsage();
  private lastElu = performance.eventLoopUtilization();
  private lastAt = performance.now();
  private gcCount = 0;
  private gcDurationMs = 0;
  readonly counters = {
    eligibilityCalls: 0,
    eligibilitySubjects: 0,
    eligibilityRows: 0,
    nonceClaims: 0,
    nonceReplays: 0,
    outboxRowsClaimed: 0,
    deliveryAttempts: 0,
    deliveryFailures: 0,
    acknowledgments: 0,
    duplicates: 0,
    invalidReceipts: 0,
    workerTicks: 0,
  };
  private flushFailures = 0;
  private poolState = { active: 0, idle: 0, waiting: 0 };

  constructor() {
    if (!this.enabled) return;
    this.loopDelay.enable();
    this.gc = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        this.gcCount++;
        this.gcDurationMs += entry.duration;
      }
    });
    try {
      this.gc.observe({ entryTypes: ["gc"] });
    } catch {
      this.gc.disconnect();
    }
    this.interval = setInterval(() => this.sample(), this.intervalMs());
    this.interval.unref();
  }

  private intervalMs(): number {
    const value = Number(process.env.UP42B_INSTRUMENTATION_INTERVAL_MS || 5000);
    return Number.isInteger(value) && value >= 1000 && value <= 60000
      ? value
      : 5000;
  }

  record(stage: string, elapsedMs: number, failed = false): void {
    if (!this.enabled || !isStage(stage)) return;
    const target = this.metrics.get(stage);
    if (!target) return;
    observe(target.timings, elapsedMs);
    if (failed) target.errors++;
  }

  increment(
    name: keyof AuthLifecycleInstrumentation["counters"],
    amount = 1,
  ): void {
    if (this.enabled && Number.isFinite(amount) && amount >= 0)
      this.counters[name] += amount;
  }

  setPoolState(active: number, idle: number, waiting: number): void {
    if (!this.enabled) return;
    this.poolState = {
      active: Math.max(0, active),
      idle: Math.max(0, idle),
      waiting: Math.max(0, waiting),
    };
  }

  sample(): Record<string, unknown> | undefined {
    if (!this.enabled) return;
    const cpu = process.cpuUsage(this.lastCpu);
    const memory = process.memoryUsage();
    const elu = performance.eventLoopUtilization(this.lastElu);
    const sample = {
      captured_at: new Date().toISOString(),
      interval_ms: Number((performance.now() - this.lastAt).toFixed(1)),
      role: process.env.UP42B_PROCESS_ROLE || "auth-lifecycle",
      pid: process.pid,
      uptime_s: Number(process.uptime().toFixed(3)),
      cpu_user_ms: Number((cpu.user / 1000).toFixed(3)),
      cpu_system_ms: Number((cpu.system / 1000).toFixed(3)),
      rss_bytes: memory.rss,
      heap_used_bytes: memory.heapUsed,
      heap_allocated_bytes: memory.heapTotal,
      external_bytes: memory.external,
      event_loop_utilization: Number(elu.utilization.toFixed(5)),
      event_loop_delay_ms: {
        mean: Number((this.loopDelay.mean / 1e6 || 0).toFixed(3)),
        p99: Number((this.loopDelay.percentile(99) / 1e6 || 0).toFixed(3)),
        max: Number((this.loopDelay.max / 1e6 || 0).toFixed(3)),
      },
      gc_count_delta: this.gcCount,
      gc_duration_ms_delta: Number(this.gcDurationMs.toFixed(3)),
    };
    this.lastCpu = process.cpuUsage();
    this.lastElu = performance.eventLoopUtilization();
    this.lastAt = performance.now();
    this.gcCount = 0;
    this.gcDurationMs = 0;
    this.loopDelay.reset();
    this.samples.push(sample);
    if (this.samples.length > 512) this.samples.shift();
    this.flush();
    return sample;
  }

  toJSON() {
    return {
      schema_version: 1,
      assignment_id: "UP-4A.2B.1",
      run_id: process.env.UP42B_RUN_ID || "NOT_SET",
      enabled: this.enabled,
      role: process.env.UP42B_PROCESS_ROLE || "auth-lifecycle",
      counters: this.counters,
      database_pool: this.poolState,
      stages: Object.fromEntries(
        [...this.metrics].map(([name, value]) => [
          name,
          {
            timings_ms: snapshotHistogram(value.timings),
            errors: value.errors,
          },
        ]),
      ),
      process_samples: this.samples,
      output_write_failures: this.flushFailures,
    };
  }

  flush(): void {
    if (!this.enabled || !this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(this.toJSON()) + "\n", {
        mode: 0o600,
      });
      renameSync(temporary, this.file);
    } catch {
      this.flushFailures++;
    }
  }

  shutdown(): void {
    if (this.interval) clearInterval(this.interval);
    this.gc?.disconnect();
    if (this.enabled) this.sample();
    this.flush();
  }
}

export const authLifecycleInstrumentation = new AuthLifecycleInstrumentation();
