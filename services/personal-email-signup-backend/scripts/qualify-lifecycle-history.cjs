// Privileged, disposable predecessor fixture. Never run against a shared database.
const { Client } = require("pg");
const { createHash, createHmac, randomBytes } = require("node:crypto");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const url = new URL(process.env.DATABASE_URL_AUTH || "invalid:");
assert.equal(process.env.AUTH_HISTORY_FIXTURE_DISPOSABLE, "true");
assert(["127.0.0.1", "localhost"].includes(url.hostname));
assert.equal(url.pathname, "/phase1_up43abr");
const db = new Client({ connectionString: url.href });
const hash = (value) => createHash("sha256").update(value).digest("hex");
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const q = (sql, args) => db.query(sql, args);
const keys = Object.fromEntries(
  ["Profile", "Chat", "Realtime"].map((service) => [service, randomBytes(32)]),
);
async function seed() {
  await q("BEGIN");
  // The disposable fixture controls only the clock during historical provisioning.
  // Restore the published clock function before committing.
  await q(`CREATE OR REPLACE FUNCTION public.auth_lifecycle_now() RETURNS timestamptz
    LANGUAGE sql VOLATILE AS $$ SELECT date_trunc('milliseconds',
      coalesce(nullif(current_setting('fixture.now',true),'')::timestamptz,clock_timestamp())) $$`);
  for (let n = 1; n <= 4; n++) {
    const s = id(n),
      op = id(100 + n),
      req = id(200 + n),
      decision = id(300 + n),
      permanent = id(400 + n);
    await q("SELECT set_config('fixture.now','2019-12-31T00:00:00Z',true)");
    await q(
      'INSERT INTO public."User" (id,username,email,"isVerified","updatedAt") VALUES ($1,$2,$3,true,now())',
      [s, `fixture_${n}`, `fixture_${n}@example.test`],
    );
    if (n === 4) continue;
    await q("SELECT set_config('fixture.now','2020-01-01T00:00:00Z',true)");
    await q(
      `UPDATE auth_lifecycle.account SET voluntary='PENDING_DELETION',prior_state='ACTIVE',
      request_id=$2,requested_at='2020-01-01Z',deadline='2020-01-31Z',decision_id=$3,permanent_id=$4 WHERE subject=$1`,
      [s, req, decision, permanent],
    );
    await q(
      "SELECT auth_lifecycle.append_event($1,$2,'REQUEST_DELETION','2020-01-01Z')",
      [s, op],
    );
    await q(
      `INSERT INTO auth_lifecycle.disposition(request_id,subject,policy,selection_op,selected_at,status)
      VALUES ($1,$2,'PUBLIC_CONTRIBUTIONS_ANONYMIZE',$3,'2020-01-01Z','PENDING')`,
      [req, s, op],
    );
    if (n === 3) continue;
    await q("SELECT set_config('fixture.now','2020-01-31T00:00:00Z',true)");
    await q(
      "UPDATE auth_lifecycle.account SET voluntary='DELETION_IN_PROGRESS' WHERE subject=$1",
      [s],
    );
    await q(
      "SELECT auth_lifecycle.append_event($1,$2,'FINALIZE_DELETION','2020-01-31Z')",
      [s, permanent],
    );
    const rev = (
      await q("SELECT revision FROM auth_lifecycle.account WHERE subject=$1", [
        s,
      ])
    ).rows[0].revision;
    await q(
      `UPDATE auth_lifecycle.disposition SET terminal_op=$2,terminal_revision=$3,
      completed_at='2020-01-31Z',status='AWAITING_CONSUMERS' WHERE request_id=$1`,
      [req, permanent, rev],
    );
    const requestHash = hash(
      JSON.stringify(["auth-account-deletion-v1", s, permanent]),
    );
    const receipts = ["Profile", "Chat", "Realtime"].map((service) => ({
      operationId: permanent,
      subject: s,
      requestHash,
      lifecycleRevision: rev,
      state: "FENCED",
      receiptHash: createHmac("sha256", keys[service])
        .update(`receipt.${permanent}.${s}.${rev}.${requestHash}.FENCED`)
        .digest("hex"),
    }));
    for (const [index, r] of receipts.entries()) {
      assert.equal(r.operationId, permanent);
      assert.equal(r.subject, s);
      assert.equal(r.requestHash, requestHash);
      assert.equal(r.lifecycleRevision, rev);
      assert.equal(r.state, "FENCED");
      const service = ["Profile", "Chat", "Realtime"][index];
      assert.equal(
        r.receiptHash,
        createHmac("sha256", keys[service])
          .update(`receipt.${permanent}.${s}.${rev}.${requestHash}.FENCED`)
          .digest("hex"),
      );
    }
    const resource = `account:${s}`;
    const receipt = {
      receiptId: permanent,
      operationId: permanent,
      resourceKeys: [resource],
      kind: "AUTH_SOURCE_COMMITTED",
      transactionId: "1",
      payloadHash: requestHash,
      fenceEpochs: { [resource]: 1 },
      committedAt: "2020-01-31T00:00:00.000Z",
      result: {
        operationId: permanent,
        state: "CLEANUP_IN_PROGRESS",
        lifecycleRevision: rev,
      },
    };
    await q(
      `INSERT INTO public.safety_operations(id,request_hash,operation_type,caller_service_id,subjects,resource_keys,
      state,request_metadata,source_receipt,updated_at) VALUES($1,$2,'ACCOUNT_MUTATION','auth-account-lifecycle',
      ARRAY[$3::uuid],ARRAY[$4],'SOURCE_COMMITTED',$5,$6,now())`,
      [
        permanent,
        requestHash,
        s,
        resource,
        JSON.stringify({
          purpose: "ACCOUNT_DELETION_V1",
          phase: "CLEANUP_IN_PROGRESS",
          fenceReceipts: receipts,
          lifecycleRevision: rev,
        }),
        JSON.stringify(receipt),
      ],
    );
    await q(
      "INSERT INTO account_deletion_tombstones(auth_subject,lifecycle_revision,deleted_at) VALUES($1,$2,'2020-01-31Z')",
      [s, rev],
    );
    await q('DELETE FROM public."User" WHERE id=$1', [s]);
    await q("UPDATE safety_operations SET state='FINALIZED' WHERE id=$1", [
      permanent,
    ]);
    await q(
      "UPDATE safety_operations SET request_metadata=jsonb_set(request_metadata,'{phase}',to_jsonb($2::text)) WHERE id=$1",
      [
        permanent,
        n === 1 ? "CLEANUP_COMPLETED" : "CLEANUP_HELD_RETENTION_REVIEW",
      ],
    );
  }
  // Generate actual bound confirmation history using the predecessor settlement function.
  const rows = (
    await q(
      "SELECT subject,revision,event FROM auth_lifecycle.journal ORDER BY subject,revision",
    )
  ).rows;
  for (const row of rows) {
    const canonical = JSON.stringify(
      Object.fromEntries(
        Object.entries(row.event).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      ),
    );
    const ack = {
      consumer: "profile",
      subject: row.subject,
      eventId: row.event.eventId,
      revision: Number(row.revision),
      digest: hash(canonical),
      outcome: "duplicate",
      currentRevision: Number(row.revision),
      quarantined: false,
    };
    const token = id(500 + Number(row.revision));
    await q(
      "UPDATE auth_lifecycle.delivery SET claim=$3,next_attempt=clock_timestamp()+interval '10 seconds' WHERE subject=$1 AND revision=$2 AND consumer='profile'",
      [row.subject, row.revision, token],
    );
    await q("SELECT auth_lifecycle.settle($1,$2,$3,$4)", [
      token,
      row.subject,
      row.revision,
      JSON.stringify(ack),
    ]);
  }
  const chronology = (
    await q(`SELECT count(*)::int AS violations FROM (
    SELECT (event->>'occurredAt')::timestamptz AS at,
      lag((event->>'occurredAt')::timestamptz) OVER (PARTITION BY subject ORDER BY revision) AS prior
    FROM auth_lifecycle.journal) t WHERE at<prior`)
  ).rows[0];
  assert.equal(chronology.violations, 0);
  await q(`CREATE OR REPLACE FUNCTION public.auth_lifecycle_now() RETURNS timestamptz
    LANGUAGE sql VOLATILE AS $$SELECT date_trunc('milliseconds',clock_timestamp())$$`);
  await q("COMMIT");
}
const tables = [
  "auth_lifecycle.account",
  "auth_lifecycle.journal",
  "auth_lifecycle.delivery",
  "auth_lifecycle.disposition",
  "auth_lifecycle.challenge",
  "auth_lifecycle.security_notifications",
  "public.account_deletion_tombstones",
  "public.safety_operations",
  'public."User"',
];
async function inventory() {
  const result = {};
  for (const table of tables) {
    const rows = (
      await q(
        `SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text COLLATE "C"`,
      )
    ).rows.map((r) => r.row);
    result[table] = { count: rows.length, sha256: hash(JSON.stringify(rows)) };
  }
  const catalog = (
    await q(`SELECT kind,identity,definition FROM (
    SELECT 'constraint' AS kind,n.nspname||'.'||c.relname||'.'||k.conname AS identity,
      pg_get_constraintdef(k.oid,true)||' validated='||k.convalidated AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='auth_lifecycle' OR (n.nspname='public' AND c.relname IN
      ('account_deletion_tombstones','safety_operations','safety_resources','User'))
    UNION ALL
    SELECT 'index',n.nspname||'.'||c.relname,pg_get_indexdef(c.oid)
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace tn ON tn.oid=t.relnamespace
    WHERE tn.nspname='auth_lifecycle' OR (tn.nspname='public' AND t.relname IN
      ('account_deletion_tombstones','safety_operations','safety_resources','User'))
    ) x ORDER BY kind,identity COLLATE "C"`)
  ).rows;
  result.catalog = {
    count: catalog.length,
    sha256: hash(JSON.stringify(catalog)),
  };
  return result;
}
async function main() {
  await db.connect();
  try {
    if (process.argv[2] === "seed") await seed();
    else if (process.argv[2] === "snapshot") {
      const inv = await inventory();
      fs.writeFileSync(process.argv[3], JSON.stringify(inv, null, 2) + "\n");
      console.log(JSON.stringify(inv));
    } else if (process.argv[2] === "compare") {
      const before = JSON.parse(fs.readFileSync(process.argv[3]));
      const after = await inventory();
      assert.deepEqual(after, before);
      const checks = (
        await q(`SELECT
        (SELECT count(*) FROM account_deletion_tombstones t JOIN auth_lifecycle.account a ON a.subject=t.auth_subject WHERE a.voluntary='DELETED' AND a.revision=t.lifecycle_revision+1 AND EXISTS (SELECT FROM auth_lifecycle.journal j WHERE j.subject=t.auth_subject AND j.revision=t.lifecycle_revision AND j.event->>'action'='FINALIZE_DELETION')) AS fences,
        (SELECT count(*) FROM safety_operations WHERE request_metadata->>'phase'='CLEANUP_HELD_RETENTION_REVIEW' AND state='FINALIZED') AS holds,
        (SELECT count(*) FROM auth_lifecycle.delivery WHERE status='CONFIRMED' AND receipt IS NOT NULL) AS confirmed,
        (SELECT count(*) FROM auth_lifecycle.disposition WHERE status='AWAITING_CONSUMERS') AS terminal_dispositions,
        (SELECT count(*) FROM auth_lifecycle.account WHERE voluntary='PENDING_DELETION') AS unresolved,
        (SELECT count(*) FROM public."User" u JOIN auth_lifecycle.account a ON a.subject=u.id WHERE a.voluntary='ACTIVE') AS controls
        `)
      ).rows[0];
      assert.deepEqual(checks, {
        fences: "2",
        holds: "1",
        confirmed: "4",
        terminal_dispositions: "2",
        unresolved: "1",
        controls: "1",
      });
      const chronology = (
        await q(`SELECT count(*)::int AS violations FROM (
        SELECT (event->>'occurredAt')::timestamptz AS at,
          lag((event->>'occurredAt')::timestamptz) OVER (PARTITION BY subject ORDER BY revision) AS prior
        FROM auth_lifecycle.journal) t WHERE at<prior`)
      ).rows[0];
      assert.equal(chronology.violations, 0);
      const receipts = (
        await q(`SELECT s.id,s.request_hash,s.request_metadata,s.source_receipt,
        t.lifecycle_revision FROM safety_operations s JOIN account_deletion_tombstones t
        ON t.auth_subject=s.subjects[1] WHERE s.state='FINALIZED'`)
      ).rows;
      assert.equal(receipts.length, 2);
      for (const r of receipts) {
        const m = r.request_metadata,
          receipt = r.source_receipt;
        assert.equal(receipt.operationId, r.id);
        assert.equal(receipt.receiptId, r.id);
        assert.equal(receipt.payloadHash, r.request_hash);
        assert.equal(m.lifecycleRevision, r.lifecycle_revision);
        assert.equal(m.fenceReceipts.length, 3);
        for (const f of m.fenceReceipts) {
          assert.equal(f.operationId, r.id);
          assert.equal(f.requestHash, r.request_hash);
          assert.equal(f.lifecycleRevision, r.lifecycle_revision);
          assert.equal(f.state, "FENCED");
          assert.match(f.receiptHash, /^[0-9a-f]{64}$/);
        }
      }
      console.log(
        JSON.stringify({
          preserved: true,
          inventory: after,
          checks,
          receiptBindingsChecked: receipts.length,
        }),
      );
    } else throw Error("Unknown mode");
  } finally {
    await db.end();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
