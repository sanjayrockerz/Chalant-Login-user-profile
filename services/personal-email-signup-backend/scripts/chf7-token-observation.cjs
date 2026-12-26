"use strict";

// Optional preflight in the disposable Community CHF-2 launcher. The reader
// remains Auth's real non-owner Prisma pool. A separate synthetic fixture
// writer submits fenced verification and pending-deletion changes only.
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { Client } = require("pg");
const { PrismaClient } = require("@prisma/client");
const {
  SafetyOrderingService,
} = require("../src/safety-ordering/safety-ordering.service");
const {
  AccountManagementService,
} = require("../src/canonical-auth/account-management");

async function qualify({ auth, seed, issue, admin, credentials }) {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.CHF7_R6_AUTH_PROOF, "1");
  const runtime = new URL(process.env.DATABASE_URL_AUTH);
  const fixture = new URL("/chf2_auth", process.env.CHF2_PG_ADMIN_URL);
  assert(
    runtime.protocol === "postgresql:" &&
      runtime.hostname === "127.0.0.1" &&
      Number(runtime.port) > 1024 &&
      runtime.port !== "5432" &&
      runtime.pathname === "/chf2_auth" &&
      runtime.username === "chf2_auth_app" &&
      runtime.host === fixture.host &&
      runtime.protocol === fixture.protocol &&
      fixture.username === "postgres" &&
      !runtime.search,
  );
  const reader = new Client({
    connectionString: runtime.href,
    statement_timeout: 2000,
    connectionTimeoutMillis: 2000,
  });
  const writer = new PrismaClient({
    datasources: { db: { url: fixture.href } },
  });
  const safety = new SafetyOrderingService(writer);
  const report = { denied: [], restored: [] };
  const ids = Array.from({ length: 6 }, () => randomUUID());
  const denied = (promise, status = 401) =>
    assert.rejects(promise, (error) => error.getStatus?.() === status);

  await reader.connect();
  try {
    const role = await reader.query(`SELECT 1 FROM pg_roles r WHERE
      rolname=current_user AND current_user='chf2_auth_app' AND NOT rolsuper AND NOT rolbypassrls
      AND NOT pg_is_in_recovery()
      AND has_table_privilege('public.identity_sessions','SELECT')
      AND has_table_privilege('public."User"','SELECT')
      AND NOT has_table_privilege('public.identity_sessions','UPDATE')
      AND NOT has_table_privilege('public."User"','UPDATE')`);
    assert.equal(role.rowCount, 1);
    report.runtimeReader = true;

    const { tokens } = await seed(ids);
    // Pause at the actual Prisma statement boundary without mutating the
    // application singleton or adding a test hook to the production path.
    const interleave = async (subject, action) => {
      const probe = Object.create(auth);
      let observations = 0;
      probe.prisma = {
        accountDeletionTombstone: auth.prisma.accountDeletionTombstone,
        async $queryRaw(sql, ...values) {
          const result = await auth.prisma.$queryRaw(sql, ...values);
          observations++;
          if (observations === 1) {
            assert.equal(result.length, 1);
            assert.equal(result[0].id, subject);
            if (!report.plan) {
              const query = sql.reduce((q, part, i) => q + "$" + i + part);
              const plan = (
                await reader.query(
                  "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query,
                  values,
                )
              ).rows[0]["QUERY PLAN"][0].Plan;
              assert.equal(plan["Actual Rows"], 1);
              const nodes = (p) => [
                p["Node Type"],
                ...(p.Plans || []).flatMap(nodes),
              ];
              report.plan = {
                nodes: nodes(plan),
                rows: plan["Actual Rows"],
                hits: plan["Shared Hit Blocks"],
              };
            }
            await action(result[0].sessionId);
          }
          return result;
        },
      };
      await denied(probe.authenticateAccessTokenContext(tokens[subject]));
      assert.equal(observations, 2);
    };
    const restore = async (subject) => {
      const token = await issue(subject);
      const check = await auth.authenticateAccessTokenContext(token);
      assert.equal(check.principal.subject, subject);
    };
    const [revoked, suspended, unverified, pending, expired, live] = ids;
    await interleave(revoked, (sid) => auth.revokeSession(revoked, sid));
    report.denied.push("revocation");
    await restore(revoked);
    report.restored.push("fresh login after revoke");

    const status = (accountStatus) =>
      auth.changeAccountStatus({
        operationId: randomUUID(),
        targetId: suspended,
        actorId: admin,
        accountStatus,
      });
    await interleave(suspended, () => status("SUSPENDED"));
    report.denied.push("suspension");
    await status("ACTIVE");
    await restore(suspended);
    report.restored.push("reactivation");

    const verify = (isVerified) =>
      safety.runAccountMutation({
        operationId: randomUUID(),
        subjectId: unverified,
        commandHash: createHash("sha256")
          .update(
            JSON.stringify(["fixture-verification", unverified, isVerified]),
          )
          .digest("hex"),
        commit: async (tx) => {
          const changed = await tx.user.updateMany({
            where: { id: unverified },
            data: { isVerified },
          });
          assert.equal(changed.count, 1);
        },
      });
    await interleave(unverified, () => verify(false));
    report.denied.push("verification change");
    await verify(true);
    await restore(unverified);
    report.restored.push("verified login");

    const management = new AccountManagementService(
      auth,
      auth.redis,
      auth.prisma,
      writer,
      safety,
      undefined,
      auth.config,
    );
    const { managementToken } = await management.login(
      credentials.get(pending),
    );
    await interleave(pending, async () => {
      const decision = await management.change(
        "REQUEST_DELETION",
        "Bearer " + managementToken,
        randomUUID(),
        {
          confirm: true,
          disposition: "PUBLIC_CONTRIBUTIONS_ANONYMIZE",
        },
      );
      assert.equal(decision.state, "PENDING_DELETION");
    });
    report.denied.push("pending deletion");

    await interleave(expired, (sid) =>
      auth.safetyPrisma.identitySession.update({
        where: { id: sid },
        data: { expiresAt: new Date(Date.now() - 1000) },
      }),
    );
    report.denied.push("session expiry");

    const malformed = auth.jwt.sign(
      { sub: live, sid: "invalid", typ: "canonical-access" },
      {
        issuer: "r3-canonical-identity",
        audience: "r3-api",
        algorithm: "HS256",
        expiresIn: 30,
      },
    );
    // The existing Prisma UUID input failure maps to unavailability.
    await denied(auth.authenticateAccessTokenContext(malformed), 503);
    report.malformedSession = 503;
    const fault = Object.create(auth);
    let cancelled = false;
    fault.prisma = {
      $queryRaw: () =>
        auth.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout='15ms'`;
          try {
            return await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.2)`;
          } catch (error) {
            cancelled = error.meta?.code === "57014";
            throw error;
          }
        }),
    };
    await denied(fault.authenticateAccessTokenContext(tokens[live]), 503);
    assert(cancelled);
    report.serverTimeout = 503;
    await restore(live);
    report.restored.push("timeout recovery");
    return report;
  } finally {
    await Promise.all([reader.end(), writer.$disconnect()]);
  }
}
module.exports = { qualify };
