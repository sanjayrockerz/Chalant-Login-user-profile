import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repo = resolve(root, "../..");
const require = createRequire(join(root, "package.json"));
const { Client } = require("pg");
const baseline = "eaa9401b6e4fe2c5aa32e96bd3dc77efce637aea";
const images = {
  postgres: "postgres:16.15-alpine",
  redis: "redis:7.4.12-alpine",
};
const tag = randomUUID().slice(0, 8);
const resource = `ci64c-p1-${tag}`;
const names = {
  postgres: `${resource}-postgres`,
  redis: `${resource}-redis`,
  freshDb: "auth_p1_fresh",
  upgradeDb: "auth_p1_upgrade",
  migration: "auth_p1_migrator",
  runtime: "auth_p1_runtime",
  fixture: "auth_p1_fixture",
};
const passwords = {
  postgres: randomBytes(24).toString("hex"),
  migration: randomBytes(24).toString("hex"),
  runtime: randomBytes(24).toString("hex"),
  fixture: randomBytes(24).toString("hex"),
  hmac: randomBytes(32).toString("hex"),
};
let postgresId;
let redisId;
let tempDir;

function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function url(user, password, port, database) {
  return `postgresql://${user}:${password}@127.0.0.1:${port}/${database}`;
}

function sqlIdentifier(value) {
  assert.match(value, /^[a-z][a-z0-9_]*$/);
  return `"${value}"`;
}

async function connectWithRetry(connectionString) {
  let lastError;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 500,
    });
    try {
      await client.connect();
      return client;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => {});
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  throw lastError ?? new Error("PostgreSQL did not become ready");
}

function canonicalFreshSql(schema, databaseUrl) {
  const prisma = join(root, "node_modules/prisma/build/index.js");
  const result = spawnSync(
    process.execPath,
    [
      prisma,
      "migrate",
      "diff",
      "--from-empty",
      "--to-schema-datamodel",
      schema,
      "--script",
    ],
    {
      cwd: root,
      env: { ...process.env, DATABASE_URL_AUTH: databaseUrl },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  if (result.status !== 0) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error(
      `Prisma canonical baseline generation failed for ${schema}`,
    );
  }
  return result.stdout;
}

async function applySql(databaseUrl, sql, label) {
  const client = await connectWithRetry(databaseUrl);
  try {
    await client.query(sql);
  } catch (error) {
    throw new Error(
      `${label} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await client.end();
  }
}

async function bootstrapDatabases(pgPort) {
  const adminUrl = url("postgres", passwords.postgres, pgPort, "postgres");
  const admin = await connectWithRetry(adminUrl);
  try {
    for (const [role, password] of [
      [names.migration, passwords.migration],
      [names.runtime, passwords.runtime],
      [names.fixture, passwords.fixture],
    ]) {
      await admin.query(
        `CREATE ROLE ${sqlIdentifier(role)} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      );
    }
    for (const database of [names.freshDb, names.upgradeDb]) {
      await admin.query(
        `CREATE DATABASE ${sqlIdentifier(database)} OWNER ${sqlIdentifier(names.migration)}`,
      );
      await admin.query(
        `GRANT CONNECT ON DATABASE ${sqlIdentifier(database)} TO ${sqlIdentifier(names.runtime)}, ${sqlIdentifier(names.fixture)}`,
      );
    }
  } finally {
    await admin.end();
  }
  return {
    adminUrl,
    freshMigrationUrl: url(
      names.migration,
      passwords.migration,
      pgPort,
      names.freshDb,
    ),
    upgradeMigrationUrl: url(
      names.migration,
      passwords.migration,
      pgPort,
      names.upgradeDb,
    ),
    freshRuntimeUrl: url(
      names.runtime,
      passwords.runtime,
      pgPort,
      names.freshDb,
    ),
    freshFixtureUrl: url(
      names.fixture,
      passwords.fixture,
      pgPort,
      names.freshDb,
    ),
  };
}

async function grantFreshAuthorityRead(freshMigrationUrl, fixtureUrl) {
  const migration = await connectWithRetry(freshMigrationUrl);
  const fixture = await connectWithRetry(fixtureUrl);
  try {
    await migration.query(
      `GRANT USAGE ON SCHEMA public, auth_lifecycle TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT SELECT (id,"accountStatus",account_status_version,"isVerified") ON public."User" TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT SELECT (auth_subject,lifecycle_revision) ON public.account_deletion_tombstones TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT SELECT (id,state,updated_at,request_hash,subjects,request_metadata) ON public.safety_operations TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT SELECT (subject,revision,voluntary,suspended,disabled) ON auth_lifecycle.account TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT SELECT (subject,revision,eligible) ON public.auth_lifecycle_current TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT SELECT (auth_subject,designation,state,revision) ON public.platform_designation_facts TO ${sqlIdentifier(names.runtime)}`,
    );
    await migration.query(
      `GRANT USAGE ON SCHEMA public TO ${sqlIdentifier(names.fixture)}`,
    );
    await migration.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_designation_facts TO ${sqlIdentifier(names.fixture)}`,
    );
    const roleState = await migration.query(
      `SELECT r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
              EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AS has_membership,
              EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='public' AND n.nspowner=r.oid) AS owns_schema,
              EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relowner=r.oid) AS owns_relation
         FROM pg_roles r WHERE r.rolname=$1`,
      [names.runtime],
    );
    assert.deepEqual(roleState.rows[0], {
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      has_membership: false,
      owns_schema: false,
      owns_relation: false,
    });
    const tablePrivileges = await fixture.query(
      `SELECT has_column_privilege($1,'public.platform_designation_facts','auth_subject','SELECT') AS can_read,
              has_table_privilege($1,'public.platform_designation_facts','INSERT') AS can_insert,
              has_table_privilege($1,'public.platform_designation_facts','UPDATE') AS can_update,
              has_table_privilege($1,'public.platform_designation_facts','DELETE') AS can_delete`,
      [names.runtime],
    );
    assert.deepEqual(tablePrivileges.rows[0], {
      can_read: true,
      can_insert: false,
      can_update: false,
      can_delete: false,
    });
  } finally {
    await fixture.end();
    await migration.end();
  }
}

function cleanup() {
  for (const id of [redisId, postgresId]) {
    if (!id) continue;
    try {
      const owner = docker(
        "inspect",
        id,
        "--format",
        `{{ index .Config.Labels "com.chalant.validation" }}`,
      );
      if (owner !== resource) {
        throw new Error(
          "Disposable container ownership label does not match this run",
        );
      }
      docker("stop", id);
    } catch {
      // A missing container is already clean. Never stop an unverified resource.
    }
  }
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
}

async function main() {
  assert.equal(
    docker(
      "context",
      "inspect",
      "--format",
      "{{.Endpoints.docker.Host}}",
    ).startsWith("unix://"),
    true,
    "Docker must use a local Unix socket",
  );
  for (const image of Object.values(images)) docker("image", "inspect", image);
  const localCommit = execFileSync(
    "git",
    ["rev-parse", `${baseline}^{commit}`],
    { cwd: repo, encoding: "utf8" },
  ).trim();
  assert.equal(localCommit, baseline, "accepted Auth parent is unavailable");

  const pgPassword = passwords.postgres;
  postgresId = docker(
    "run",
    "--rm",
    "--detach",
    "--pull=never",
    "--name",
    names.postgres,
    "--label",
    `com.chalant.validation=${resource}`,
    "--memory",
    "512m",
    "--cpus",
    "2",
    "--tmpfs",
    "/var/lib/postgresql/data:rw,size=512m",
    "--publish",
    "127.0.0.1::5432",
    "-e",
    `POSTGRES_PASSWORD=${pgPassword}`,
    "-e",
    "POSTGRES_USER=postgres",
    "-e",
    "POSTGRES_DB=postgres",
    images.postgres,
  );
  redisId = docker(
    "run",
    "--rm",
    "--detach",
    "--pull=never",
    "--name",
    names.redis,
    "--label",
    `com.chalant.validation=${resource}`,
    "--memory",
    "128m",
    "--cpus",
    "1",
    "--publish",
    "127.0.0.1::6379",
    images.redis,
    "redis-server",
    "--save",
    "",
    "--appendonly",
    "no",
    "--maxmemory",
    "32mb",
  );
  const pgPort = docker("port", postgresId, "5432/tcp").split(":").at(-1);
  const redisPort = docker("port", redisId, "6379/tcp").split(":").at(-1);
  const db = await bootstrapDatabases(pgPort);

  const baselineDir = mkdtempSync(join(tmpdir(), "ci64c-p1-eaa-prisma-"));
  tempDir = baselineDir;
  const archive = execFileSync(
    "git",
    [
      "archive",
      baseline,
      "services/personal-email-signup-backend/prisma/auth.schema.prisma",
      "services/personal-email-signup-backend/prisma/migrations",
    ],
    { cwd: repo, maxBuffer: 64 * 1024 * 1024 },
  );
  execFileSync("tar", ["-x", "-C", baselineDir], { input: archive });
  const baselineSchema = join(
    baselineDir,
    "services/personal-email-signup-backend/prisma/auth.schema.prisma",
  );

  // The accepted Auth baseline intentionally treats pre-canonical migrations
  // as immutable historical evidence. Build both test databases from the
  // canonical schema generated by the repository's documented fresh-init
  // path, then execute the new additive migration on each database.
  const baselineSql = canonicalFreshSql(baselineSchema, db.upgradeMigrationUrl);
  await applySql(
    db.upgradeMigrationUrl,
    baselineSql,
    "accepted canonical upgrade fixture",
  );
  const lifecycleSql = [
    "20261220100000_account_management/migration.sql",
    "20261220110000_lifecycle_delivery/migration.sql",
  ].map((relative) =>
    execFileSync("cat", [join(root, "prisma/migrations", relative)], {
      encoding: "utf8",
    }),
  );
  for (const sql of lifecycleSql) {
    await applySql(
      db.upgradeMigrationUrl,
      sql,
      "accepted Auth lifecycle foundation migration",
    );
  }
  const preservedSubject = randomUUID();
  const upgrade = await connectWithRetry(db.upgradeMigrationUrl);
  try {
    await upgrade.query(
      `INSERT INTO public."User"(id,username,email,"isVerified","updatedAt")
       VALUES ($1::uuid,$2,$3,false,now())`,
      [
        preservedSubject,
        `upgrade-${preservedSubject}`,
        `upgrade-${preservedSubject}@example.invalid`,
      ],
    );
  } finally {
    await upgrade.end();
  }
  const currentSchema = join(root, "prisma/auth.schema.prisma");
  const designationMigration = join(
    root,
    "prisma/migrations/20261222120000_platform_designation_authority/migration.sql",
  );
  const migrationSql = execFileSync("cat", [designationMigration], {
    encoding: "utf8",
  });
  await applySql(
    db.upgradeMigrationUrl,
    migrationSql,
    "upgrade designation migration",
  );
  const freshBaselineSql = canonicalFreshSql(
    baselineSchema,
    db.freshMigrationUrl,
  );
  await applySql(
    db.freshMigrationUrl,
    freshBaselineSql,
    "fresh canonical schema",
  );
  for (const sql of lifecycleSql) {
    await applySql(
      db.freshMigrationUrl,
      sql,
      "fresh Auth lifecycle foundation migration",
    );
  }
  await applySql(
    db.freshMigrationUrl,
    migrationSql,
    "fresh designation migration",
  );
  // Replay R2 after the legacy seed, before testing the current Auth model.
  const optionalHandle = execFileSync(
    "cat",
    [join(root, "prisma/migrations/20261227120000_optional_auth_username/migration.sql")],
    { encoding: "utf8" },
  );
  for (const database of [db.freshMigrationUrl, db.upgradeMigrationUrl]) {
    await applySql(database, optionalHandle, "Auth username nullability");
  }
  const retirement = readFileSync(
    join(root, "prisma/migrations/20261228120000_retire_auth_profile_fields/migration.sql"),
    "utf8",
  );
  // A dependent view must stop the migration before any columns are lost.
  // An enum dependency fails at the final DROP and must roll back the entire DDL.
  const probe = await connectWithRetry(db.upgradeMigrationUrl);
  try {
    await probe.query('CREATE VIEW r4b_reader AS SELECT username FROM public."User"');
    await assert.rejects(probe.query(retirement), /Unexpected dependency on a retired field/);
    await probe.query("ROLLBACK");
    await probe.query("DROP VIEW r4b_reader");
    await probe.query('CREATE TABLE r4b_history (state public."OnboardingStatus")');
    await assert.rejects(probe.query(retirement), { code: "2BP01" });
    await probe.query("ROLLBACK");
    assert.equal(
      (await probe.query('SELECT username FROM public."User" WHERE id=$1', [preservedSubject]))
        .rows[0].username,
      `upgrade-${preservedSubject}`,
    );
    await probe.query("DROP TABLE r4b_history");
  } finally {
    await probe.end();
  }
  for (const database of [db.freshMigrationUrl, db.upgradeMigrationUrl]) {
    await applySql(database, retirement, "Auth profile retirement");
  }
  const alignment = spawnSync(
    process.execPath,
    [
      join(root, "node_modules/prisma/build/index.js"),
      "migrate",
      "diff",
      "--from-url",
      db.freshMigrationUrl,
      "--to-schema-datamodel",
      currentSchema,
      "--script",
    ],
    {
      cwd: root,
      env: { ...process.env, DATABASE_URL_AUTH: db.freshMigrationUrl },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  if (alignment.status !== 0)
    throw new Error("fresh schema alignment check failed");
  assert.match(
    alignment.stdout,
    /-- This is an empty migration\./,
    "fresh schema must align with Prisma",
  );
  const upgradeAlignment = spawnSync(
    process.execPath,
    [
      join(root, "node_modules/prisma/build/index.js"),
      "migrate",
      "diff",
      "--from-url",
      db.upgradeMigrationUrl,
      "--to-schema-datamodel",
      currentSchema,
      "--script",
    ],
    {
      cwd: root,
      env: { ...process.env, DATABASE_URL_AUTH: db.upgradeMigrationUrl },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  if (upgradeAlignment.status !== 0)
    throw new Error("upgrade schema alignment check failed");
  assert.match(
    upgradeAlignment.stdout,
    /-- This is an empty migration\./,
    "upgrade schema must align with Prisma",
  );

  const upgradeVerify = await connectWithRetry(db.upgradeMigrationUrl);
  try {
    const rows = await upgradeVerify.query(
      `SELECT id::text,email,"isVerified" FROM public."User" WHERE id=$1::uuid`,
      [preservedSubject],
    );
    assert.equal(
      rows.rowCount,
      1,
      "upgrade must preserve pre-existing account data",
    );
    assert.equal(rows.rows[0].id, preservedSubject);
    assert.equal(rows.rows[0].email, `upgrade-${preservedSubject}@example.invalid`);
    assert.equal(rows.rows[0].isVerified, false);
    const assignments = await upgradeVerify.query(
      "SELECT count(*)::int AS count FROM public.platform_designation_facts",
    );
    assert.equal(
      assignments.rows[0].count,
      0,
      "migration must not assign users",
    );
  } finally {
    await upgradeVerify.end();
  }
  await grantFreshAuthorityRead(db.freshMigrationUrl, db.freshFixtureUrl);

  const appEnv = {
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: db.freshRuntimeUrl,
    DATABASE_URL_AUTH: db.freshRuntimeUrl,
    AUTH_SAFETY_DATABASE_URL: db.freshRuntimeUrl,
    AUTH_REQUIRE_SEPARATE_DATABASE_ROLES: "true",
    AUTH_RUNTIME_DATABASE_ROLE: names.runtime,
    AUTH_SAFETY_DATABASE_ROLE: names.runtime,
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    JWT_SECRET: randomBytes(32).toString("hex"),
    COOKIE_SECRET: randomBytes(32).toString("hex"),
    AUTH_P1_RUNTIME_DATABASE_URL: db.freshRuntimeUrl,
    AUTH_P1_FIXTURE_DATABASE_URL: db.freshFixtureUrl,
    AUTH_P1_MIGRATION_DATABASE_URL: db.freshMigrationUrl,
    AUTH_P1_FIXTURE_HMAC_KEY: passwords.hmac,
    AUTH_INTROSPECTION_CLIENTS_JSON: JSON.stringify({
      ["ci64c-p1-fixture-consumer"]: {
        protocolVersions: ["v2"],
        keys: { "fixture-key-1": passwords.hmac },
        audiences: ["community-creator-authority"],
        scopes: ["community.creator_discovery.authority.observe"],
      },
    }),
  };
  const runner = spawnSync(
    process.execPath,
    [
      "-r",
      "ts-node/register",
      "scripts/ci64c-p1-platform-authority-acceptance.ts",
    ],
    {
      cwd: root,
      env: appEnv,
      encoding: "utf8",
      timeout: 180_000,
    },
  );
  if (runner.stdout) process.stdout.write(runner.stdout);
  if (runner.stderr) process.stderr.write(runner.stderr);
  assert.equal(runner.status, 0, "native Auth authority acceptance failed");

  console.log(
    "CI64C_P1_DATABASE_DIAGNOSTICS " +
      JSON.stringify({
        runtimeRole: names.runtime,
        migrationRole: names.migration,
        fixtureRole: names.fixture,
        diagnosticRequests: 10,
        setBasedAuthorityQueryShape:
          "source inspected; the acceptance emits request latency and error counts",
        databaseContainerMemory: "512 MiB",
        databaseContainerCpu: "2",
        databaseImage: images.postgres,
        redisImage: images.redis,
        freshCanonicalBaselineAndAdditiveMigration: "passed",
        lifecycleFoundationMigrations:
          "20261220100000 and 20261220110000 applied to disposable databases",
        upgradeFromAcceptedEaa: "passed",
        prismaSchemaDiffFresh: "empty",
        prismaSchemaDiffUpgrade: "empty",
        preExistingUpgradeAccountPreserved: true,
        migrationCreatedDesignations: 0,
      }),
  );
}

main()
  .catch((error) => {
    console.error("CI6.4C-P1 disposable PostgreSQL acceptance failed");
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => cleanup());
