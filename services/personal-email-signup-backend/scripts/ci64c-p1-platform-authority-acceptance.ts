import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { AddressInfo } from "node:net";
import { Client } from "pg";
import { NestFactory } from "@nestjs/core";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { AppModule } from "../src/app.module";
import { PlatformAuthorityController } from "../src/canonical-auth/platform-authority.controller";
import { PlatformAuthorityModule } from "../src/canonical-auth/platform-authority.module";
import {
  PLATFORM_AUTHORITY_AUDIENCE,
  PLATFORM_AUTHORITY_SCOPE,
  PLATFORM_AUTHORITY_VERSION,
} from "../src/canonical-auth/platform-authority.types";

const serviceId = "ci64c-p1-fixture-consumer";
const keyId = "fixture-key-1";
const key = process.env.AUTH_P1_FIXTURE_HMAC_KEY ?? "";
const requesterPath =
  "/internal/v1/community/creator-authority/requester/observe";
const targetsPath = "/internal/v1/community/creator-authority/targets/observe";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function requireLoopbackUrl(name: string, expectedUser: string): URL {
  const value = process.env[name];
  assert.ok(value, `${name} is required`);
  const url = new URL(value);
  assert.ok(
    ["127.0.0.1", "localhost"].includes(url.hostname),
    `${name} must target disposable loopback PostgreSQL`,
  );
  assert.equal(decodeURIComponent(url.username), expectedUser);
  assert.match(url.pathname, /^\/auth_p1_fresh$/);
  return url;
}

const runtimeUrl = requireLoopbackUrl(
  "AUTH_P1_RUNTIME_DATABASE_URL",
  "auth_p1_runtime",
);
const fixtureUrl = requireLoopbackUrl(
  "AUTH_P1_FIXTURE_DATABASE_URL",
  "auth_p1_fixture",
);
const migrationUrl = requireLoopbackUrl(
  "AUTH_P1_MIGRATION_DATABASE_URL",
  "auth_p1_migrator",
);
assert.equal(key.length >= 64, true, "fixture HMAC key must be 32+ bytes");

type RequestBody = Record<string, unknown>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((name) => `${JSON.stringify(name)}:${canonicalJson(object[name])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function requesterBody(actor: string, values: RequestBody = {}): RequestBody {
  return {
    contractVersion: 1,
    providerVersion: PLATFORM_AUTHORITY_VERSION,
    action: "REQUESTER_AUTHORITY_OBSERVE",
    audience: PLATFORM_AUTHORITY_AUDIENCE,
    scope: PLATFORM_AUTHORITY_SCOPE,
    requestAttemptId: randomUUID(),
    actorAuthSubject: actor,
    scopeDigest: hex("synthetic-community-scope"),
    intentDigest: hex("synthetic-creator-discovery-intent"),
    deadlineUnixMs: Date.now() + 4_000,
    ...values,
  };
}

function targetsBody(
  actor: string,
  targets: string[],
  values: RequestBody = {},
): RequestBody {
  return {
    contractVersion: 1,
    providerVersion: PLATFORM_AUTHORITY_VERSION,
    action: "TARGET_AUTHORITY_OBSERVE",
    audience: PLATFORM_AUTHORITY_AUDIENCE,
    scope: PLATFORM_AUTHORITY_SCOPE,
    requestAttemptId: randomUUID(),
    actorAuthSubject: actor,
    scopeDigest: hex("synthetic-community-scope"),
    intentDigest: hex("synthetic-creator-discovery-intent"),
    deadlineUnixMs: Date.now() + 4_000,
    targetAuthSubjects: targets,
    ...values,
  };
}

function signedHeaders(
  body: RequestBody,
  path: string,
  options: {
    signerBody?: RequestBody;
    signerService?: string;
    timestamp?: number;
  } = {},
) {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = randomBytes(32).toString("base64url");
  const signingBody = options.signerBody ?? body;
  const bodyDigest = hex(canonicalJson(signingBody));
  const canonical = JSON.stringify([
    2,
    timestamp,
    options.signerService ?? serviceId,
    "POST",
    path,
    "",
    nonce,
    bodyDigest,
    PLATFORM_AUTHORITY_AUDIENCE,
    PLATFORM_AUTHORITY_SCOPE,
  ]);
  const signature = createHmac("sha256", key).update(canonical).digest("hex");
  return {
    "content-type": "application/json",
    "x-auth-service-id": options.signerService ?? serviceId,
    "x-auth-key-id": keyId,
    "x-auth-timestamp": String(timestamp),
    "x-auth-nonce": nonce,
    "x-auth-signature": signature,
  };
}

async function post(
  baseUrl: string,
  path: string,
  body: RequestBody,
  options: {
    signerBody?: RequestBody;
    signerService?: string;
    timestamp?: number;
  } = {},
) {
  const started = performance.now();
  const response = await fetch(baseUrl + path, {
    method: "POST",
    headers: signedHeaders(body, path, options),
    body: JSON.stringify(body),
    redirect: "error",
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return {
    status: response.status,
    body: json,
    bytes: Buffer.byteLength(text),
    elapsedMs: performance.now() - started,
  };
}

async function createAccount(
  client: Client,
  subject: string,
  status: "ACTIVE" | "SUSPENDED" | "DISABLED" = "ACTIVE",
  verified = true,
) {
  assert.match(subject, UUID);
  await client.query(
    `INSERT INTO public."User"
       (id, username, email, "accountStatus", "isVerified", "updatedAt")
     VALUES ($1::uuid, $2, $3, $4::"UserAccountStatus", $5, now())`,
    [
      subject,
      `fixture-${subject}`,
      `fixture-${subject}@example.invalid`,
      status,
      verified,
    ],
  );
}

async function addDesignation(
  client: Client,
  subject: string,
  designation: "CURATOR" | "CREATOR",
) {
  await client.query(
    `INSERT INTO public.platform_designation_facts
       (id, auth_subject, designation, state, revision)
     VALUES ($1::uuid, $2::uuid, $3::"PlatformDesignationKind", 'CURRENT', 1)`,
    [randomUUID(), subject, designation],
  );
}

async function revokeDesignation(
  client: Client,
  subject: string,
  designation: "CURATOR" | "CREATOR",
) {
  const result = await client.query(
    `UPDATE public.platform_designation_facts
        SET state='REVOKED', revision=revision+1,
            revoked_at=transaction_timestamp()
      WHERE auth_subject=$1::uuid AND designation=$2::"PlatformDesignationKind"
        AND state='CURRENT'
      RETURNING revision::text AS revision`,
    [subject, designation],
  );
  assert.equal(result.rowCount, 1);
  return result.rows[0].revision as string;
}

async function assertRejected(
  baseUrl: string,
  path: string,
  body: RequestBody,
  expectedStatus: number,
  options: Parameters<typeof post>[3] = {},
) {
  const response = await post(baseUrl, path, body, options);
  assert.equal(response.status, expectedStatus, JSON.stringify(response.body));
  return response;
}

async function main() {
  const migration = new Client({ connectionString: migrationUrl.toString() });
  const fixture = new Client({ connectionString: fixtureUrl.toString() });
  await migration.connect();
  await fixture.connect();
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    const ids = {
      actorCurrent: randomUUID(),
      actorOrdinary: randomUUID(),
      actorRevocable: randomUUID(),
      actorConcurrent: randomUUID(),
      targetCreator: randomUUID(),
      targetBoth: randomUUID(),
      targetPlain: randomUUID(),
      targetRevocableCreator: randomUUID(),
      actorSuspended: randomUUID(),
      targetUnverified: randomUUID(),
      missingLifecycle: randomUUID(),
      conflict: randomUUID(),
      deleted: randomUUID(),
      unknown: randomUUID(),
    };
    for (const subject of [
      ids.actorCurrent,
      ids.actorOrdinary,
      ids.actorRevocable,
      ids.actorConcurrent,
      ids.targetCreator,
      ids.targetBoth,
      ids.targetPlain,
      ids.targetRevocableCreator,
      ids.actorSuspended,
      ids.targetUnverified,
      ids.missingLifecycle,
      ids.conflict,
    ]) {
      await createAccount(
        migration,
        subject,
        subject === ids.actorSuspended ? "SUSPENDED" : "ACTIVE",
        subject !== ids.targetUnverified,
      );
    }
    await migration.query(
      `INSERT INTO public.account_deletion_tombstones(auth_subject,lifecycle_revision)
     VALUES ($1::uuid, 9)`,
      [ids.deleted],
    );
    await migration.query(
      `DELETE FROM auth_lifecycle.account WHERE subject=$1::uuid`,
      [ids.missingLifecycle],
    );
    await migration.query(
      `UPDATE auth_lifecycle.account SET suspended=true WHERE subject=$1::uuid`,
      [ids.conflict],
    );
    for (const [subject, designation] of [
      [ids.actorCurrent, "CURATOR"],
      [ids.actorRevocable, "CURATOR"],
      [ids.actorConcurrent, "CURATOR"],
      [ids.actorSuspended, "CURATOR"],
      [ids.targetCreator, "CREATOR"],
      [ids.targetBoth, "CREATOR"],
      [ids.targetBoth, "CURATOR"],
      [ids.targetRevocableCreator, "CREATOR"],
    ] as Array<[string, "CURATOR" | "CREATOR"]>) {
      await addDesignation(fixture, subject, designation);
    }

    app = await NestFactory.create(PlatformAuthorityModule, {
      logger: false,
      abortOnError: false,
    });
    await app.listen(0, "127.0.0.1");
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const passed: string[] = [];
    const check = async (id: string, run: () => Promise<void>) => {
      await run();
      passed.push(id);
    };
    const appImports =
      (Reflect.getMetadata(MODULE_METADATA.IMPORTS, AppModule) as unknown[]) ??
      [];
    const canonicalControllers =
      (Reflect.getMetadata(
        MODULE_METADATA.CONTROLLERS,
        (await import("../src/canonical-auth/canonical-auth.module"))
          .CanonicalAuthModule,
      ) as unknown[]) ?? [];

    await check("P1-01 current eligible platform Curator", async () => {
      const result = await post(
        baseUrl,
        requesterPath,
        requesterBody(ids.actorCurrent),
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.outcome, "AUTHORIZED");
      assert.deepEqual(result.body.requester, {
        accountEligibility: "ELIGIBLE",
        curatorDesignation: "CURRENT",
        accountStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE",
        accountStatusRevision: 0,
        lifecycleRevision: "1",
        designationRevision: "1",
      });
    });

    await check("P1-02 applicable current Creator designation", async () => {
      const result = await post(
        baseUrl,
        targetsPath,
        targetsBody(ids.actorCurrent, [ids.targetCreator]),
      );
      assert.equal(result.body.outcome, "COMPLETE");
      assert.equal(
        (result.body.targets as Array<Record<string, unknown>>)[0]
          .creatorDesignation,
        "CURRENT",
      );
    });

    await check("P1-03 independent Curator and Creator facts", async () => {
      const result = await post(
        baseUrl,
        targetsPath,
        targetsBody(ids.actorCurrent, [ids.targetBoth]),
      );
      assert.equal(result.body.outcome, "COMPLETE");
      assert.equal(
        (result.body.targets as Array<Record<string, unknown>>)[0]
          .creatorDesignation,
        "CURRENT",
      );
      const requester = await post(
        baseUrl,
        requesterPath,
        requesterBody(ids.targetBoth),
      );
      assert.equal(requester.body.outcome, "AUTHORIZED");
    });

    await check("P1-04 account without either designation", async () => {
      const targetResult = await post(
        baseUrl,
        targetsPath,
        targetsBody(ids.actorCurrent, [ids.targetPlain]),
      );
      assert.equal(targetResult.body.outcome, "COMPLETE");
      assert.equal(
        (targetResult.body.targets as Array<Record<string, unknown>>)[0]
          .creatorDesignation,
        "ABSENT",
      );
      const requesterResult = await post(
        baseUrl,
        requesterPath,
        requesterBody(ids.actorOrdinary),
      );
      assert.equal(requesterResult.body.outcome, "DENIED");
    });

    await check("P1-05 complete bounded exact subject coverage", async () => {
      const requested = [
        ids.targetBoth,
        ids.targetCreator,
        ids.targetPlain,
      ].sort();
      const result = await post(
        baseUrl,
        targetsPath,
        targetsBody(ids.actorCurrent, requested),
      );
      assert.equal(result.body.complete, true);
      assert.equal(result.body.requestedCount, requested.length);
      assert.equal(result.body.coveredCount, requested.length);
      assert.deepEqual(
        (result.body.targets as Array<Record<string, unknown>>).map(
          (target) => target.authSubject,
        ),
        requested,
      );
    });

    await check(
      "P1-06 exact source revision and expiry correspondence",
      async () => {
        const body = requesterBody(ids.actorCurrent);
        const result = await post(baseUrl, requesterPath, body);
        assert.equal(result.status, 200);
        assert.equal(result.body.requestAttemptId, body.requestAttemptId);
        assert.equal(result.body.actorAuthSubject, ids.actorCurrent);
        assert.equal(result.body.scopeDigest, body.scopeDigest);
        assert.equal(result.body.intentDigest, body.intentDigest);
        assert.match(String(result.body.authorityRevision), /^[a-f0-9]{64}$/);
        const deadlineUnixMs = Number(body.deadlineUnixMs);
        assert.ok(
          Date.parse(String(result.body.expiresAt)) >
            Date.parse(String(result.body.observedAt)),
        );
        assert.ok(Date.parse(String(result.body.expiresAt)) <= deadlineUnixMs);
      },
    );

    await check(
      "P1-07 requester and target authority are independent",
      async () => {
        const requesterResult = await post(
          baseUrl,
          requesterPath,
          requesterBody(ids.actorCurrent),
        );
        const targetResult = await post(
          baseUrl,
          targetsPath,
          targetsBody(ids.actorCurrent, [ids.targetPlain]),
        );
        assert.ok(requesterResult.body.requester);
        assert.ok(Array.isArray(targetResult.body.targets));
        assert.equal("requester" in targetResult.body, false);
      },
    );

    await check(
      "P1-08 repeat observation has stable source revision",
      async () => {
        const body = requesterBody(ids.actorCurrent);
        const first = await post(baseUrl, requesterPath, body);
        const second = await post(baseUrl, requesterPath, body);
        assert.equal(
          first.body.authorityRevision,
          second.body.authorityRevision,
        );
        assert.notEqual(first.body.expiresAt, undefined);
      },
    );

    await check(
      "P1-09 ordinary active requester cannot obtain Curator authority",
      async () => {
        const result = await post(
          baseUrl,
          requesterPath,
          requesterBody(ids.actorOrdinary),
        );
        assert.equal(result.body.outcome, "DENIED");
      },
    );

    await check(
      "P1-10 Curation role cannot substitute for designation",
      async () => {
        const body = {
          ...requesterBody(ids.actorOrdinary),
          curationRole: "EDITOR",
        };
        await assertRejected(baseUrl, requesterPath, body, 400);
      },
    );

    await check(
      "P1-11 Community appointment and enrollment cannot substitute",
      async () => {
        const body = {
          ...requesterBody(ids.actorOrdinary),
          communityEnrollment: "ENROLLED",
          communityAppointment: "CURATOR",
        };
        await assertRejected(baseUrl, requesterPath, body, 400);
      },
    );

    await check(
      "P1-12 revocation changes requester authority and revision",
      async () => {
        const body = requesterBody(ids.actorRevocable);
        const first = await post(baseUrl, requesterPath, body);
        assert.equal(first.body.outcome, "AUTHORIZED");
        const revision = await revokeDesignation(
          fixture,
          ids.actorRevocable,
          "CURATOR",
        );
        const second = await post(baseUrl, requesterPath, body);
        assert.equal(second.body.outcome, "DENIED");
        assert.notEqual(
          first.body.authorityRevision,
          second.body.authorityRevision,
        );
        assert.equal(
          (second.body.requester as Record<string, unknown>)
            .designationRevision,
          revision,
        );
      },
    );

    await check("P1-13 Creator designation change is observed", async () => {
      const body = targetsBody(ids.actorCurrent, [ids.targetRevocableCreator]);
      const first = await post(baseUrl, targetsPath, body);
      const before = (first.body.targets as Array<Record<string, unknown>>)[0];
      assert.equal(before.creatorDesignation, "CURRENT");
      const revision = await revokeDesignation(
        fixture,
        ids.targetRevocableCreator,
        "CREATOR",
      );
      const second = await post(baseUrl, targetsPath, body);
      const after = (second.body.targets as Array<Record<string, unknown>>)[0];
      assert.equal(after.creatorDesignation, "REVOKED");
      assert.equal(after.designationRevision, revision);
      assert.notEqual(
        first.body.authorityRevision,
        second.body.authorityRevision,
      );
    });

    await check(
      "P1-14 a stored designation cannot override restrictions",
      async () => {
        const result = await post(
          baseUrl,
          requesterPath,
          requesterBody(ids.actorSuspended),
        );
        assert.equal(result.body.outcome, "DENIED");
        assert.equal(
          (result.body.requester as Record<string, unknown>).accountEligibility,
          "RESTRICTED",
        );
      },
    );

    await check("P1-15 deletion tombstone is a definitive denial", async () => {
      const result = await post(
        baseUrl,
        requesterPath,
        requesterBody(ids.deleted),
      );
      assert.equal(result.body.outcome, "DENIED");
      assert.equal(
        (result.body.requester as Record<string, unknown>).accountEligibility,
        "DELETED",
      );
    });

    await check("P1-16 unknown Auth subject remains unresolved", async () => {
      const result = await post(
        baseUrl,
        requesterPath,
        requesterBody(ids.unknown),
      );
      assert.equal(result.body.outcome, "UNRESOLVED");
    });

    await check("P1-17 missing lifecycle source is unresolved", async () => {
      const result = await post(
        baseUrl,
        targetsPath,
        targetsBody(ids.actorCurrent, [ids.missingLifecycle]),
      );
      assert.equal(result.body.outcome, "COMPLETE");
      assert.equal(
        (result.body.targets as Array<Record<string, unknown>>)[0]
          .accountEligibility,
        "UNRESOLVED",
      );
    });

    await check("P1-18 contradictory account sources fail closed", async () => {
      const result = await post(
        baseUrl,
        targetsPath,
        targetsBody(ids.actorCurrent, [ids.conflict]),
      );
      assert.equal(result.body.outcome, "COMPLETE");
      assert.equal(
        (result.body.targets as Array<Record<string, unknown>>)[0]
          .accountEligibility,
        "CONFLICT",
      );
    });

    await check(
      "P1-19 substituted actor identity fails request authentication",
      async () => {
        const signed = requesterBody(ids.actorCurrent);
        const changed = { ...signed, actorAuthSubject: ids.actorOrdinary };
        await assertRejected(baseUrl, requesterPath, changed, 401, {
          signerBody: signed,
        });
      },
    );

    await check(
      "P1-20 exact target set is preserved without omissions",
      async () => {
        const requested = [
          ids.actorCurrent,
          ids.targetBoth,
          ids.targetCreator,
          ids.targetPlain,
        ].sort();
        const result = await post(
          baseUrl,
          targetsPath,
          targetsBody(ids.actorCurrent, requested),
        );
        assert.equal(
          result.body.requestedSubjectsDigest,
          hex(JSON.stringify(requested)),
        );
        assert.equal(result.body.requestedCount, requested.length);
        assert.equal(result.body.coveredCount, requested.length);
        assert.deepEqual(
          (result.body.targets as Array<Record<string, unknown>>).map(
            (target) => target.authSubject,
          ),
          requested,
        );
      },
    );

    await check("P1-21 unauthorized service caller is rejected", async () => {
      await assertRejected(
        baseUrl,
        requesterPath,
        requesterBody(ids.actorCurrent),
        401,
        { signerService: "unregistered-service" },
      );
    });

    await check("P1-22 wrong audience and purpose are rejected", async () => {
      await assertRejected(
        baseUrl,
        requesterPath,
        { ...requesterBody(ids.actorCurrent), audience: "wrong-audience" },
        400,
      );
      await assertRejected(
        baseUrl,
        requesterPath,
        { ...requesterBody(ids.actorCurrent), scope: "auth:subject:resolve" },
        400,
      );
    });

    await check(
      "P1-23 tampered scope and intent bindings fail HMAC validation",
      async () => {
        const signed = requesterBody(ids.actorCurrent);
        const changed = { ...signed, intentDigest: hex("different-intent") };
        await assertRejected(baseUrl, requesterPath, changed, 401, {
          signerBody: signed,
        });
      },
    );

    await check(
      "P1-24 unsupported authority contract version is rejected",
      async () => {
        const body = { ...requesterBody(ids.actorCurrent), contractVersion: 9 };
        await assertRejected(baseUrl, requesterPath, body, 400);
      },
    );

    await check("P1-25 expired request deadline is rejected", async () => {
      const body = requesterBody(ids.actorCurrent, {
        deadlineUnixMs: Date.now() - 1,
      });
      await assertRejected(baseUrl, requesterPath, body, 400);
    });

    await check(
      "P1-26 malformed, empty, duplicate and oversized sets are rejected",
      async () => {
        const duplicate = [ids.targetPlain, ids.targetPlain].sort();
        await assertRejected(
          baseUrl,
          targetsPath,
          targetsBody(ids.actorCurrent, duplicate),
          400,
        );
        await assertRejected(
          baseUrl,
          targetsPath,
          targetsBody(ids.actorCurrent, []),
          400,
        );
        const oversized = Array.from({ length: 101 }, () =>
          randomUUID(),
        ).sort();
        await assertRejected(
          baseUrl,
          targetsPath,
          targetsBody(ids.actorCurrent, oversized),
          400,
        );
      },
    );

    await check(
      "P1-27 unavailable authority source cannot produce positive facts",
      async () => {
        await migration.query(
          `REVOKE SELECT ON public.platform_designation_facts FROM auth_p1_runtime`,
        );
        try {
          const result = await post(
            baseUrl,
            requesterPath,
            requesterBody(ids.actorCurrent),
          );
          assert.equal(result.status, 503);
          assert.equal(result.body.outcome, undefined);
        } finally {
          await migration.query(
            `GRANT SELECT ON public.platform_designation_facts TO auth_p1_runtime`,
          );
        }
      },
    );

    await check(
      "P1-28 concurrent source transitions never yield partial coverage",
      async () => {
        const requests = Array.from({ length: 12 }, () =>
          post(
            baseUrl,
            targetsPath,
            targetsBody(ids.actorConcurrent, [ids.targetPlain]),
          ),
        );
        const transition = (async () => {
          for (let index = 0; index < 8; index += 1) {
            if (index % 2 === 0) {
              await revokeDesignation(fixture, ids.actorConcurrent, "CURATOR");
            } else {
              await fixture.query(
                `UPDATE public.platform_designation_facts
                    SET state='CURRENT',revision=revision+1,revoked_at=NULL
                  WHERE auth_subject=$1::uuid AND designation='CURATOR'`,
                [ids.actorConcurrent],
              );
            }
          }
        })();
        const [results] = await Promise.all([
          Promise.all(requests),
          transition,
        ]);
        for (const result of results) {
          assert.equal(result.status, 200);
          if (result.body.outcome === "COMPLETE") {
            assert.equal(result.body.complete, true);
            assert.equal(result.body.coveredCount, 1);
            assert.equal((result.body.targets as unknown[]).length, 1);
          } else {
            assert.equal(result.body.outcome, "DENIED");
            assert.equal(result.body.complete, false);
            assert.deepEqual(result.body.targets, []);
          }
        }
      },
    );

    await check(
      "P1-29 restricted application role cannot write designations",
      async () => {
        const runtime = new Client({ connectionString: runtimeUrl.toString() });
        await runtime.connect();
        try {
          const privileges = await runtime.query(
            `SELECT has_table_privilege(current_user,'public.platform_designation_facts','INSERT') AS can_insert,
                  has_table_privilege(current_user,'public.platform_designation_facts','UPDATE') AS can_update,
                  has_table_privilege(current_user,'public.platform_designation_facts','DELETE') AS can_delete`,
          );
          assert.deepEqual(privileges.rows[0], {
            can_insert: false,
            can_update: false,
            can_delete: false,
          });
          await assert.rejects(
            runtime.query(
              `INSERT INTO public.platform_designation_facts(auth_subject,designation)
             VALUES ($1::uuid,'CURATOR')`,
              [ids.actorOrdinary],
            ),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            runtime.query(
              `UPDATE public.platform_designation_facts
                  SET state='REVOKED',revision=revision+1,revoked_at=now()
                WHERE auth_subject=$1::uuid AND designation='CURATOR'`,
              [ids.actorCurrent],
            ),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            runtime.query(
              `DELETE FROM public.platform_designation_facts
                WHERE auth_subject=$1::uuid AND designation='CURATOR'`,
              [ids.actorCurrent],
            ),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            fixture.query(
              `UPDATE public.platform_designation_facts
                  SET state='CURRENT',revision=revision+1,revoked_at=NULL
                WHERE auth_subject=$1::uuid AND designation='CURATOR'`,
              [ids.actorCurrent],
            ),
            (error: { code?: string }) => error.code === "23514",
          );
        } finally {
          await runtime.end();
        }
      },
    );

    await check(
      "P1-30 authority route is absent from production app composition",
      async () => {
        assert.equal(appImports.includes(PlatformAuthorityModule), false);
        assert.equal(
          canonicalControllers.includes(PlatformAuthorityController),
          false,
        );
      },
    );

    const measurement = async (body: RequestBody, path: string) => {
      const result = await post(baseUrl, path, body);
      assert.equal(result.status, 200);
      return {
        latencyMs: Number(result.elapsedMs.toFixed(2)),
        bytes: result.bytes,
      };
    };
    const single = await measurement(
      requesterBody(ids.actorCurrent),
      requesterPath,
    );
    const diagnosticTargets: string[] = [];
    for (let index = 0; index < 100; index += 1) {
      const subject = randomUUID();
      diagnosticTargets.push(subject);
      await createAccount(migration, subject);
      if (index < 2) await addDesignation(fixture, subject, "CREATOR");
    }
    diagnosticTargets.sort();
    const batchResult = await measurement(
      targetsBody(ids.actorCurrent, diagnosticTargets),
      targetsPath,
    );
    const concurrentStarted = performance.now();
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, index) => {
        const chunk = diagnosticTargets.slice(index * 12, index * 12 + 12);
        return measurement(targetsBody(ids.actorCurrent, chunk), targetsPath);
      }),
    );
    const concurrentElapsed = performance.now() - concurrentStarted;
    const latencies = [
      single.latencyMs,
      batchResult.latencyMs,
      ...concurrent.map((x) => x.latencyMs),
    ].sort((a, b) => a - b);
    const percentile = (values: number[], p: number) =>
      values[Math.ceil(values.length * p) - 1] ?? 0;
    console.log(
      "CI64C_P1_DIAGNOSTICS " +
        JSON.stringify({
          databaseQueryShape:
            "one set-based authority SELECT plus SET LOCAL per request",
          singleRequester: single,
          boundedTargetBatch100: batchResult,
          concurrentRequests: 8,
          concurrentRequestElapsedMs: Number(concurrentElapsed.toFixed(2)),
          concurrentResponses: concurrent,
          latencySampleCount: latencies.length,
          p50LatencyMs: percentile(latencies, 0.5),
          p95LatencyMs: percentile(latencies, 0.95),
          errors: 0,
        }),
    );
    console.log(
      `CI64C_P1_ACCEPTANCE ${passed.length}/30 ` + passed.join(" | "),
    );
    assert.equal(passed.length, 30);
  } finally {
    await app?.close();
    await fixture.end();
    await migration.end();
  }
}

void main().catch((error: unknown) => {
  console.error("CI6.4C-P1 platform authority acceptance failed");
  console.error(error);
  process.exitCode = 1;
});
