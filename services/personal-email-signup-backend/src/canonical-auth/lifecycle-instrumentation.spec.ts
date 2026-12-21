import { AuthLifecycleInstrumentation } from "./lifecycle-instrumentation";

describe("Auth lifecycle instrumentation", () => {
  const prior = process.env.UP42B_INSTRUMENTATION_ENABLED;

  afterEach(() => {
    if (prior === undefined) delete process.env.UP42B_INSTRUMENTATION_ENABLED;
    else process.env.UP42B_INSTRUMENTATION_ENABLED = prior;
  });

  it("records bounded lifecycle stages and counters without request identifiers", () => {
    process.env.UP42B_INSTRUMENTATION_ENABLED = "true";
    const metrics = new AuthLifecycleInstrumentation();
    metrics.record("auth_eligibility_database", 2.5);
    metrics.increment("eligibilityCalls");
    metrics.increment("eligibilitySubjects", 10);
    metrics.setPoolState(2, 1, 0);
    const result = metrics.toJSON();
    expect(result.counters).toMatchObject({
      eligibilityCalls: 1,
      eligibilitySubjects: 10,
    });
    expect(result.stages.auth_eligibility_database.timings_ms.count).toBe(1);
    expect(result.database_pool).toEqual({ active: 2, idle: 1, waiting: 0 });
    expect(Object.keys(result.stages)).toHaveLength(10);
    metrics.shutdown();
  });

  it("is inert unless explicitly enabled", () => {
    delete process.env.UP42B_INSTRUMENTATION_ENABLED;
    const metrics = new AuthLifecycleInstrumentation();
    metrics.record("request_acceptance", 99);
    metrics.increment("eligibilityCalls");
    expect(metrics.toJSON().counters.eligibilityCalls).toBe(0);
    metrics.shutdown();
  });
});
