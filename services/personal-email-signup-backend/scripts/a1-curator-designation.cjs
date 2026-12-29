// Disposable Auth acceptance. Never run against a retained database.
const assert = require("node:assert/strict");
const {
  randomUUID,
  randomBytes,
  createHash,
  createHmac,
} = require("node:crypto");
const { Client } = require("pg");
const Redis = require("ioredis");
const { PrismaClient } = require("@prisma/client");
const { Module } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const base = "../dist/personal-email-signup-backend/src/canonical-auth/";
const { CuratorDesignationController, CURATOR_ISSUERS } = require(
  base + "curator-designation.controller",
);
const { CuratorDesignationService } = require(
  base + "curator-designation.service",
);
const { InternalServiceCredentialVerifier } = require(
  base + "internal-service-credential-verifier",
);
const { AppModule } = require(base + "../app.module");
assert.equal(process.env.AUTH_A1_DISPOSABLE, "true");
const ownerUrl = new URL(process.env.AUTH_A1_FIXTURE_URL);
const runtimeUrl = new URL(process.env.AUTH_A1_RUNTIME_URL);
for (const u of [runtimeUrl, ownerUrl]) {
  assert.equal(u.hostname, "127.0.0.1");
  assert.equal(u.pathname, "/auth");
  assert.equal(u.port, ownerUrl.port);
  assert.ok(u.port && u.port !== "5432" && !u.search);
}
assert.equal(runtimeUrl.username, "auth_a1_runtime");
const port = Number(process.env.AUTH_A1_REDIS_PORT);
assert(Number.isInteger(port) && port > 1024 && port !== 6379);
const redis = new Redis({
  host: "127.0.0.1",
  port,
  db: 2,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});
const admin = new Client(ownerUrl.href);
const runtime = new Client(runtimeUrl.href);
const client = new PrismaClient({
  datasources: { db: { url: runtimeUrl.href } },
});
const audience = "auth-curator-designation",
  scope = "auth:curator:ensure";
const serviceId = "synthetic-local-owner",
  keyId = "test",
  key = randomBytes(32).toString("hex");
const verifier = new InternalServiceCredentialVerifier(
  {
    get: () => ({
      [serviceId]: {
        protocolVersions: ["v2"],
        audiences: [audience],
        scopes: [scope],
        keys: { [keyId]: key },
      },
    }),
  },
  { getClient: () => redis },
);
const route = "/internal/v2/auth/curator/ensure";
function sign(body) {
  const ts = Math.floor(Date.now() / 1000),
    nonce = randomBytes(32).toString("base64url");
  const digest = createHash("sha256")
    .update(JSON.stringify(body))
    .digest("hex");
  const material = JSON.stringify([
    2,
    ts,
    serviceId,
    "POST",
    route,
    "",
    nonce,
    digest,
    audience,
    scope,
  ]);
  return {
    "content-type": "application/json",
    "x-auth-service-id": serviceId,
    "x-auth-key-id": keyId,
    "x-auth-timestamp": String(ts),
    "x-auth-nonce": nonce,
    "x-auth-signature": createHmac("sha256", key)
      .update(material)
      .digest("hex"),
  };
}
async function subject(verified = true) {
  const id = randomUUID();
  // Older A1 fixtures can still be installed on the pre-R2 baseline.
  const { rows } = await admin.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema='public'
     AND table_name='User' AND column_name='username' AND is_nullable='NO'`,
  );
  await admin.query(
    rows.length
      ? 'INSERT INTO public."User"(id,username,email,"isVerified","updatedAt") VALUES($1,$1::uuid::text,$2,$3,now())'
      : 'INSERT INTO public."User"(id,email,"isVerified","updatedAt") VALUES($1,$2,$3,now())',
    [id, id + "@example.invalid", verified],
  );
  return id;
}
async function counts(id) {
  return (
    await admin.query(
      "SELECT (SELECT count(*)::int FROM public.platform_designation_facts WHERE auth_subject=$1) facts, count(*)::int receipts, count(*) FILTER(WHERE issued)::int created FROM auth_lifecycle.curator_designation_receipt WHERE subject=$1",
      [id],
    )
  ).rows[0];
}
const intent = (authSubject) => ({
  origin: "COMMUNITY",
  decisionId: randomUUID(),
  revision: "1",
  scopeId: randomUUID(),
  authSubject,
});
const approved = (i) => ({
  ...i,
  decision: "APPROVED",
  expiresAt: Date.now() + 1500,
});
let certify = approved;
const owner = { current: async (i) => certify(i) };
const service = new CuratorDesignationService(client, owner);
let app;
async function main() {
  await Promise.all([admin.connect(), runtime.connect(), redis.connect()]);
  const user = await subject(),
    input = intent(user);
  for (const sql of [
    "INSERT INTO public.platform_designation_facts(id,auth_subject,designation) VALUES(gen_random_uuid(),$1,'CURATOR')",
    "DELETE FROM public.platform_designation_facts WHERE auth_subject=$1",
    "SELECT * FROM auth_lifecycle.curator_designation_receipt WHERE subject=$1",
    'SELECT email FROM public."User" WHERE id=$1',
  ])
    await assert.rejects(runtime.query(sql, [user]), { code: "42501" });
  assert(
    !(Reflect.getMetadata("controllers", AppModule) || []).includes(
      CuratorDesignationController,
    ),
  );
  class TestModule {}
  Module({
    controllers: [CuratorDesignationController],
    providers: [
      {
        provide: CURATOR_ISSUERS,
        useValue: new Map([["COMMUNITY", serviceId]]),
      },
      { provide: CuratorDesignationService, useValue: service },
      { provide: InternalServiceCredentialVerifier, useValue: verifier },
    ],
  })(TestModule);
  app = await NestFactory.create(TestModule, {
    logger: false,
    abortOnError: false,
  });
  await app.listen(0, "127.0.0.1");
  const endpoint = (await app.getUrl()) + route;
  const body = { ...input, deadline: Date.now() + 4500, audience, scope },
    headers = sign(body);
  const post = (payload, h = headers) =>
    fetch(endpoint, {
      method: "POST",
      body: JSON.stringify(payload),
      headers: h,
    });
  assert.equal(
    (await post({ ...body, authSubject: randomUUID() })).status,
    401,
  );
  assert.equal(
    (await post({ ...body, origin: "CHALANT", scopeId: "GLOBAL" })).status,
    403,
  );
  assert.equal((await post({ ...body, decision: "APPROVED" })).status, 400);
  assert.equal((await post({ ...body, scope: "auth:other" })).status, 403);
  assert.equal((await service.observe(user)).outcome, "DENIED");
  console.log("A1-K runtime isolation and negative credential controls passed");
  certify = (i) => ({ ...approved(i), authSubject: randomUUID() });
  assert.equal((await service.ensure(input)).outcome, "CONFLICT");
  certify = (i) => ({ ...approved(i), expiresAt: Date.now() });
  assert.equal((await service.ensure(input)).outcome, "PENDING");
  certify = () => {
    throw Error("owner unavailable");
  };
  assert.equal((await service.ensure(input)).outcome, "PENDING");
  certify = (i) => ({ ...approved(i), decision: "DENIED" });
  assert.equal((await service.ensure(input)).outcome, "DENIED");
  certify = (i) => ({ ...approved(i), decision: "DENIED", expiresAt: 0 });
  assert.equal((await service.ensure(input)).outcome, "DENIED");
  assert.equal((await counts(user)).facts, 0);
  certify = approved;
  const unverified = await subject(false);
  assert.equal((await service.ensure(intent(unverified))).outcome, "DENIED");
  assert.equal((await counts(unverified)).facts, 0);
  assert.equal((await service.ensure(intent(randomUUID()))).outcome, "PENDING");
  const good = await post(body);
  assert.equal(good.status, 200);
  const result = await good.json();
  assert.deepEqual(result, {
    ...input,
    designationRevision: "1",
    outcome: "CURRENT",
    expiresAt: result.expiresAt,
  });
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, sign(body))).status, 200);
  assert.deepEqual(await counts(user), { facts: 1, receipts: 1, created: 1 });
  console.log(
    "A1-F refusal, unavailability, stale approval, actor substitution, v2 signed success, Redis replay and redaction passed",
  );
  const fresh = await subject(),
    a = intent(fresh),
    b = intent(fresh);
  const responses = await Promise.all(
    [a, b, a, b].map((i) => service.ensure(i)),
  );
  assert(
    responses.every(
      (r) => r.outcome === "CURRENT" && r.designationRevision === "1",
    ),
  );
  assert.deepEqual(await counts(fresh), { facts: 1, receipts: 2, created: 1 });
  assert.equal(
    (await service.ensure({ ...a, authSubject: user })).outcome,
    "CONFLICT",
  );
  assert.equal(
    (await service.ensure({ ...a, revision: "2" })).outcome,
    "CURRENT",
  );
  assert.equal((await service.ensure(a)).outcome, "CONFLICT");
  const g = { ...intent(user), origin: "CHALANT", scopeId: "GLOBAL" };
  assert.equal((await service.ensure(g)).outcome, "CURRENT");
  assert.deepEqual(await counts(user), { facts: 1, receipts: 2, created: 1 });
  console.log(
    "A1-C/F concurrent intents, no duplicate designation, revision and scope evidence passed",
  );
  const lost = intent(await subject());
  let calls = 0;
  certify = (i) => {
    if (++calls === 2) throw Error("interrupted");
    return approved(i);
  };
  assert.equal((await service.ensure(lost)).outcome, "PENDING");
  assert.equal((await counts(lost.authSubject)).created, 1);
  certify = approved;
  const restart = new CuratorDesignationService(client, owner);
  assert.equal((await restart.ensure(lost)).outcome, "CURRENT");
  assert.deepEqual(await counts(lost.authSubject), {
    facts: 1,
    receipts: 1,
    created: 1,
  });
  calls = 0;
  certify = (i) => ({
    ...approved(i),
    decision: ++calls === 2 ? "DENIED" : "APPROVED",
  });
  assert.equal((await restart.ensure(lost)).outcome, "DENIED");
  assert.equal((await restart.observe(lost.authSubject)).outcome, "CURRENT");
  await admin.query(
    "UPDATE public.platform_designation_facts SET state='REVOKED',revision=revision+1 WHERE auth_subject=$1",
    [lost.authSubject],
  );
  certify = approved;
  assert.equal((await restart.ensure(lost)).outcome, "DENIED");
  assert.equal((await restart.observe(lost.authSubject)).outcome, "DENIED");
  console.log(
    "A1-D/F interrupted acknowledgment, service reconstruction, scoped refusal, independent survival, no regrant passed",
  );
}
main()
  .catch((e) => {
    console.error(
      e.code || e.name,
      e.message.split("\n")[0],
      e.stack
        ?.split("\n")
        .find((l) => l.includes("a1-curator-designation.cjs")),
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await app?.close();
    await client.$disconnect();
    redis.disconnect();
    await Promise.all([admin.end(), runtime.end()]);
  });
