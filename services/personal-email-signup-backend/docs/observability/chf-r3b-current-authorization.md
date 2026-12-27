# CHF-7-R7D-R3B · Cost of a current Home authorization

This local engineering record covers the signed workload v1 diagnostic at Auth
`3b515e6403907f2a9d1fe59e761b52ad274793ba`. The decision is to **keep the
current runtime and schema**. A future experiment must preserve all four live
session checks and three separate lifecycle observations unless it independently
proves equivalent current-use semantics.

## What the owner executes

The trace covered 156 ordered 14-post pages on isolated PostgreSQL 16.15.
It recorded 624 token validations and 468 lifecycle requests. Each validation
read the session and account, checked the deletion tombstone and closed over
current lifecycle, session and pending protection. Each lifecycle request
claimed a nonce and made one current query. That is 18 classified SQL statements
per page. Background activity can increase database-wide totals. Profile made
one self observation and two grouped observations covering 15 subjects each.
There is no grant reuse across those observation boundaries.

Median token validation server elapsed was 3.158 ms including a 2.290 ms
session check. The latter includes the 1.436 ms restriction check. JWT
verification was 0.073 ms. The grouped lifecycle server median was 2.395 ms.
These are overlapping, instrumented wall intervals. Per-request CPU does
not follow from adding them.

## Why the indexed cleanup was rejected

For a disposable copy of the nonce table the original expiration predicate
took 0.456 ms median at 12,000 live rows. The indexed variant limited the scan
to records expired at statement start while retaining the existing volatile
clock predicate on qualifying rows. It took 0.012 ms median. If a record expires
during a wait it may be retained longer. No change to the original verification
window, replay denial or permissions is authorized by this result.

| Shared warm, eight readers | Useful per arm | Auth PG CPU ms/page |  Scheduled p95 ms | Useful pages/s through drain |
| -------------------------- | -------------: | ------------------: | ----------------: | ---------------------------: |
| Reference then variant     |             24 |       6.011 → 4.036 | 170.467 → 184.395 |                50.22 → 44.38 |
| Variant then reference     |             16 |       6.380 → 3.978 | 181.757 → 218.825 |                50.23 → 45.99 |

Values are displayed reference → variant for both orders. Both exceeded the
5% latency and throughput screens despite greater than 15% database savings.
The application CPU direction changed across installations. A concurrent
collection or worker burst is a hypothesis, not an established cause. The
older R2 figures of +19.9% and +16.4% describe combined application medians.
They must not be treated as two isolated Auth CPU increases.

## Reproduction boundary

Use the private R3B handoff's Registration.md and Reproduction.md with Home
`122a58de`, Profile `43f8df8e` and Community `40fb3f34`. Repeat dense1,
index1, index2, dense2 on fresh synthetic populations. Each Auth and Profile
database had one CPU and 512 MiB. The driver used 1, 4 and 8 synchronized
readers with separate shared, personalized and independent audiences, then
two 40-offer mixed diagnostics at 10 pages/s. Compare only common clean waves.
20 of 152 crossover waves were excluded for external CPU. Only two of three
reverse shared warm eight-reader waves were usable. Other groups have gaps.

Do not enable a new cleaner or collapse current checks on this evidence.
The next experiment should correlate the slowest request with worker CPU,
connection residence, garbage collection and Profile's two-sided checks,
while retaining the owner workload, ordered output and protective gates.
No claim of production capacity or deployment readiness follows.
