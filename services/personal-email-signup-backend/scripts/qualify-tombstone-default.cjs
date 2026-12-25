// Narrow Prisma comparison exception, guarded by the live PostgreSQL catalog.
const assert = require("node:assert/strict");
const { Client } = require("pg");
const fs = require("node:fs");
const expected =
  '-- AlterTable\nALTER TABLE "account_deletion_tombstones" ALTER COLUMN "deleted_at" SET DEFAULT CURRENT_TIMESTAMP;';
function accept(diff, catalog) {
  const validType = catalog?.type === "timestamp(6) with time zone";
  const transactionDefault = [
    "transaction_timestamp()",
    "CURRENT_TIMESTAMP",
    "now()",
  ].includes(catalog?.expression);
  if (!validType || !transactionDefault) return false;
  return (
    diff.trim() === "" ||
    (diff.trim() === expected &&
      catalog.expression === "transaction_timestamp()")
  );
}
async function main() {
  const url = new URL(process.env.DATABASE_URL_AUTH || "invalid:");
  assert.equal(process.env.AUTH_HISTORY_FIXTURE_DISPOSABLE, "true");
  assert(["127.0.0.1", "localhost"].includes(url.hostname));
  assert(/^\/phase1_up43abr(_fresh)?$/.test(url.pathname));

  const db = new Client({ connectionString: url.href });
  await db.connect();
  try {
    const catalog = (
      await db.query(`SELECT format_type(a.atttypid,a.atttypmod) AS type,
      pg_get_expr(d.adbin,d.adrelid) AS expression FROM pg_attribute a JOIN pg_attrdef d
      ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid='public.account_deletion_tombstones'::regclass AND a.attname='deleted_at'`)
    ).rows[0];
    const diff = fs.readFileSync(process.argv[2], "utf8");
    const accepted = accept(diff, catalog);
    assert.equal(
      accept(diff, { ...catalog, expression: "clock_timestamp()" }),
      false,
    );
    assert.equal(
      accept(
        diff + "\nALTER TABLE other ALTER COLUMN x SET DEFAULT 1;",
        catalog,
      ),
      false,
    );
    assert.equal(accepted, process.argv[3] !== "reject");
    console.log(
      JSON.stringify({
        catalog,
        accepted,
        negativeControl: !accept(diff, {
          ...catalog,
          expression: "clock_timestamp()",
        }),
      }),
    );
  } finally {
    await db.end();
  }
}
if (process.argv[2] === "--self-test") {
  const catalog = {
    type: "timestamp(6) with time zone",
    expression: "transaction_timestamp()",
  };
  assert.equal(accept(expected, catalog), true);
  assert.equal(
    accept("", { ...catalog, expression: "CURRENT_TIMESTAMP" }),
    true,
  );
  assert.equal(accept("", { ...catalog, expression: "now()" }), true);
  assert.equal(
    accept("", { ...catalog, expression: "clock_timestamp()" }),
    false,
  );
  assert.equal(
    accept(expected, { ...catalog, expression: "clock_timestamp()" }),
    false,
  );
  assert.equal(accept(expected + "\nALTER TABLE other;", catalog), false);
  assert.equal(
    accept("", { ...catalog, type: "timestamp(3) with time zone" }),
    false,
  );
  console.log("Comparator self-test passed");
} else
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
