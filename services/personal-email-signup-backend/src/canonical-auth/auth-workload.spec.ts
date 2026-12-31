import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { SafetyOrderingService } from "../safety-ordering/safety-ordering.service";
import { AccountStatusAdminController } from "./account-status-admin.controller";
import { AuthWorkload, blockWorkload, parseWorkload } from "./auth-workload";
import { CanonicalAuthController } from "./canonical-auth.controller";
import { CanonicalAuthService } from "./canonical-auth.service";
import { InternalServiceCredentialVerifier } from "./internal-service-credential-verifier";
import { InternalTokenValidationController } from "./internal-token-validation.controller";
import {
  LifecycleAuthorityController,
  LifecycleDelivery,
} from "./lifecycle-delivery";
import { canonical, digest } from "./lifecycle-transport";

const original = process.env;
const events: AuthWorkload[] = [];
const record = (event: unknown) => events.push(event as AuthWorkload);
const subject = randomUUID();
const operations = () => events.map((e) => [e.operation, e.priority]);
const wire = (operation: string) => ({
  v: 1,
  operation,
  deadlineUnixMs: Date.now() + 2000,
});

beforeEach(() => {
  process.env = { ...original, NODE_ENV: "test", CHALANT_WORKLOAD_V1: "true" };
  events.length = 0;
  subscribe("chalant.auth.workload", record);
});
afterEach(() => {
  unsubscribe("chalant.auth.workload", record);
  process.env = original;
  jest.restoreAllMocks();
});

it("bounds the entire extension including version, intent and expiry", () => {
  const now = Date.now();
  jest.spyOn(Date, "now").mockReturnValue(now);
  const value = wire("PROFILE_BLOCK");
  expect(parseWorkload({ ...value, deadlineUnixMs: now + 5000 })).toBeDefined();
  for (const invalid of [
    null,
    {},
    [],
    { ...value, v: 2 },
    { ...value, priority: "P0" },
    ...[
      "P0",
      "__proto__",
      "constructor",
      "LEGACY",
      "PROFILE_BLOCK ",
      "X".repeat(49),
    ].map((operation) => ({ ...value, operation })),
    ...[now, now - 1, now + 5001, now + 1.5, String(now + 1), NaN].map(
      (deadlineUnixMs) => ({ ...value, deadlineUnixMs }),
    ),
  ])
    expect(() => parseWorkload(invalid)).toThrow(BadRequestException);
  process.env.NODE_ENV = "production";
  expect(() => parseWorkload(value)).toThrow(BadRequestException);
  expect(events).toEqual([]);
});

function tokenFixture(
  id: string,
  operation?: string,
  audience = id,
  scope = "auth:token:validate",
) {
  const key = randomBytes(32).toString("hex");
  const reserve = jest.fn().mockResolvedValueOnce("OK").mockResolvedValue(null);
  const verifier = new InternalServiceCredentialVerifier(
    {
      get: () => ({
        [id]: {
          keys: { key },
          protocolVersions: ["v2"],
          audiences: [audience],
          scopes: [scope],
        },
      }),
    } as never,
    { getClient: () => ({ set: reserve }) } as never,
  );
  const verify = jest
    .fn()
    .mockResolvedValue({ principal: { subject }, sessionId: randomUUID() });
  const controller = new InternalTokenValidationController(
    { authenticateAccessTokenContext: verify } as never,
    verifier,
  );
  const body = {
    token: "fixture",
    audience,
    scope,
    ...(operation ? { workload: wire(operation) } : {}),
  };
  const now = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const signature = createHmac("sha256", key)
    .update(
      JSON.stringify([
        2,
        now,
        id,
        "POST",
        "/internal/v2/auth/token/validate",
        "",
        nonce,
        hash,
        audience,
        scope,
      ]),
    )
    .digest("hex");
  const send = (patch = {}) =>
    controller.validateV2(
      { ...body, ...patch },
      id,
      "key",
      String(now),
      nonce,
      signature,
    );
  return { send, verify, reserve, body };
}

it.each([
  ["home-feed", "HOME_PAGE_READ"],
  ["home-feed", "HOME_PAGE_CONTINUATION"],
  ["home-feed", "COMMUNITY_FEED_READ"],
  ["home-feed", "DISCOVER_CONTENT_READ"],
  ["community-service", "COMMUNITY_FEED_READ"],
  ["community-service", "DISCOVER_CONTENT_READ"],
])(
  "binds %s to its exact token-v2 operation %s with one replay claim",
  async (id, operation) => {
    const { send, verify, reserve, body } = tokenFixture(id, operation);
    await expect(send({ workload: undefined })).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      send({ workload: wire("SESSION_REVOCATION") }),
    ).rejects.toThrow(UnauthorizedException);
    expect(reserve).not.toHaveBeenCalled();
    const response = await send();
    expect(response.contractVersion).toBe(2);
    expect(response.service).toEqual({ id, audience: id, scope: body.scope });
    expect(response).not.toHaveProperty("workload");
    expect(reserve).toHaveBeenCalledTimes(1);
    await expect(send()).rejects.toThrow(UnauthorizedException);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(operations()).toEqual([[operation, "P2"]]);
  },
);

it("never elevates legacy, disabled, mismatched or unauthorized callers", async () => {
  for (const fixture of [
    tokenFixture("home-feed", "PROFILE_BLOCK"),
    tokenFixture("community-service", "HOME_PAGE_READ"),
    tokenFixture("profile", "PROFILE_UPDATE"),
    tokenFixture("home-feed", "HOME_PAGE_READ", "different"),
    tokenFixture("home-feed", "HOME_PAGE_READ", "home-feed", "different"),
  ]) {
    await expect(fixture.send()).rejects.toThrow(ForbiddenException);
    expect(fixture.verify).not.toHaveBeenCalled();
  }
  await tokenFixture("profile").send();
  delete process.env.CHALANT_WORKLOAD_V1;
  await tokenFixture("profile").send();
  await expect(
    tokenFixture("home-feed", "HOME_PAGE_READ").send(),
  ).rejects.toThrow(BadRequestException);
  expect(operations()).toEqual([["LEGACY", "P2"]]);
});

function lifecycleFixture() {
  const key = () => ({
    active: "k",
    keys: { k: randomBytes(32).toString("hex") },
  });
  const profile = key();
  const community = key();
  Object.assign(process.env, {
    ACCOUNT_LIFECYCLE_V3_ENABLED: "true",
    ACCOUNT_LIFECYCLE_AUTH_URL: "http://127.0.0.1:9011",
    ACCOUNT_LIFECYCLE_PROFILE_URL: "http://127.0.0.1:9012",
    ACCOUNT_LIFECYCLE_KEYS: JSON.stringify({
      profile,
      auth: key(),
      operator: key(),
      snapshot: key(),
    }),
    ACCOUNT_LIFECYCLE_CONSUMERS: JSON.stringify({
      community: {
        origin: "http://127.0.0.1:9013",
        purposes: ["current"],
        auth: key(),
        consumer: community,
      },
    }),
  });
  const delivery = new LifecycleDelivery({} as never);
  const seen = new Set<string>();
  const claim = jest.spyOn(delivery, "claim").mockImplementation((nonce) => {
    const fresh = !seen.has(nonce);
    seen.add(nonce);
    return Promise.resolve(fresh);
  });
  const query = jest
    .fn<Promise<{ rows: Array<{ subject: string }> }>, [unknown, unknown]>()
    .mockResolvedValue({ rows: [{ subject }] });
  Object.assign(delivery, { db: { query } });
  const controller = new LifecycleAuthorityController(delivery);
  const sign = (operation?: string, from = "profile") => {
    const fields = {
      v: 3,
      purpose: "current",
      from,
      to: "auth",
      kid: "k",
      time: Date.now(),
      nonce: randomUUID(),
      request: null,
      body: {
        subjects: [subject],
        ...(operation ? { workload: wire(operation) } : {}),
      },
    };
    const secret = from === "profile" ? profile : community;
    const mac = createHmac("sha256", Buffer.from(secret.keys.k, "hex"))
      .update("POST.lifecycle.v3." + canonical(fields))
      .digest("hex");
    return { ...fields, mac };
  };
  return { controller, sign, claim, query };
}

it("separates concurrent origins on identical lifecycle current inputs without extra reads", async () => {
  const { controller, sign, claim, query } = lifecycleFixture();
  const cases = [
    ["HOME_PAGE_READ", "P2"],
    ["HOME_PAGE_CONTINUATION", "P2"],
    ["COMMUNITY_FEED_READ", "P2"],
    ["DISCOVER_CONTENT_READ", "P2"],
    ["PROFILE_PUBLIC_READ", "P2"],
    ["PROFILE_FOLLOW", "P1"],
    ["PROFILE_UNFOLLOW", "P1"],
    ["PROFILE_UPDATE", "P1"],
    ["PROFILE_RESTORE_PUBLIC_VISIBILITY", "P1"],
    ["PROFILE_RESTRICT_VISIBILITY", "P0"],
    ["PROFILE_BLOCK", "P0"],
    ["REQUIRED_PROTECTIVE_RECOVERY", "P0"],
    ["LEGACY", "P2"],
  ];
  const requests = cases.map(([op]) => sign(op === "LEGACY" ? undefined : op));
  const replies = await Promise.all(requests.map((r) => controller.current(r)));
  replies.forEach((reply, i) => {
    expect(reply.request).toBe(digest(requests[i]));
    expect(reply.body).toEqual({ accounts: [{ subject }] });
  });
  expect(claim).toHaveBeenCalledTimes(cases.length);
  expect(query).toHaveBeenCalledTimes(cases.length);
  expect(operations()).toEqual(cases);
  expect(events.every(Object.isFrozen)).toBe(true);
  expect(Object.keys(events[0]).sort()).toEqual([
    "deadlineUnixMs",
    "operation",
    "priority",
    "surface",
  ]);
});

it("accepts only the authenticated lifecycle sender and exact signed body, once", async () => {
  const { controller, sign, query } = lifecycleFixture();
  const read = sign("COMMUNITY_FEED_READ", "community");
  await expect(
    controller.current({ ...read, body: sign("PROFILE_BLOCK").body }),
  ).rejects.toThrow(UnauthorizedException);
  await expect(
    controller.current(sign("PROFILE_BLOCK", "community")),
  ).rejects.toThrow(ForbiddenException);
  await expect(controller.current(sign("ACCOUNT_SUSPENSION"))).rejects.toThrow(
    ForbiddenException,
  );
  await controller.current(read);
  await expect(controller.current(read)).rejects.toThrow(UnauthorizedException);
  delete process.env.CHALANT_WORKLOAD_V1;
  await expect(controller.current(sign("PROFILE_BLOCK"))).rejects.toThrow(
    BadRequestException,
  );
  await controller.current(sign());
  expect(query).toHaveBeenCalledTimes(2);
  expect(operations()).toEqual([["COMMUNITY_FEED_READ", "P2"]]);
});

it("rechecks expiry after nonce reservation and rejects disconnected or late reads", async () => {
  const { controller, sign, claim, query } = lifecycleFixture();
  const now = jest.spyOn(Date, "now");
  let clock = Date.now();
  now.mockImplementation(() => clock);
  const request = () => sign("PROFILE_RESTRICT_VISIBILITY");
  claim.mockImplementationOnce(() => {
    clock += 2000;
    return Promise.resolve(true);
  });
  await expect(controller.current(request())).rejects.toThrow(
    BadRequestException,
  );
  await expect(
    controller.current(request(), { res: { destroyed: true } } as never),
  ).rejects.toThrow(BadRequestException);
  expect(query).not.toHaveBeenCalled();
  expect(events).toEqual([]);
  query.mockImplementationOnce(() => {
    clock += 2000;
    return Promise.resolve({ rows: [] });
  });
  await expect(controller.current(request())).rejects.toThrow(
    BadRequestException,
  );
  const token = tokenFixture("home-feed", "HOME_PAGE_READ");
  token.verify.mockImplementationOnce(() => {
    clock += 2000;
    return Promise.resolve({});
  });
  await expect(token.send()).rejects.toThrow(BadRequestException);
});

it("marks only a live session on the independent route and preserves final denial", async () => {
  const sid = randomUUID();
  const user = {
    id: subject,
    sessionId: sid,
    expiresAt: new Date(Date.now() + 60_000),
    isVerified: true,
    accountStatus: "ACTIVE",
  };
  const query = jest
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([user])
    .mockResolvedValueOnce([{ restricted: false }])
    .mockResolvedValueOnce([user])
    .mockResolvedValueOnce([{ restricted: true }]);
  const auth = new CanonicalAuthService(
    {
      $queryRaw: query,
      accountDeletionTombstone: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as never,
    {
      verify: () => ({
        sub: subject,
        sid,
        typ: "canonical-access",
        exp: Math.floor(Date.now() / 1000) + 60,
      }),
    } as never,
    undefined,
    undefined,
    undefined,
    undefined,
  );
  const guard = new JwtAuthGuard(auth);
  const controller = new CanonicalAuthController(auth);
  const run = (route: "me" | "sessions") =>
    guard.canActivate({
      getHandler: () => controller[route],
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: "Bearer test", priority: "P0" },
        }),
      }),
    } as never);
  await expect(run("me")).rejects.toThrow(UnauthorizedException);
  await expect(run("sessions")).resolves.toBe(true);
  expect(events).toEqual([]);
  await expect(run("me")).rejects.toThrow(UnauthorizedException);
  expect(operations()).toEqual([["INDEPENDENT_AUTH_CHECK", "P1"]]);
  expect(query).toHaveBeenCalledTimes(5);
});

it("distinguishes login, session revocation and suspension from invalid login and clearance", async () => {
  const user = { id: subject, isVerified: true, accountStatus: "ACTIVE" };
  const runAccountMutation = jest.fn().mockResolvedValue(undefined);
  const auth = new CanonicalAuthService(
    { user: { findUnique: jest.fn().mockResolvedValue(user) } } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { runAccountMutation } as never,
  );
  Object.assign(auth, {
    verifyPassword: jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true),
    assertSubjectNotDeletionRestricted: jest.fn().mockResolvedValue(undefined),
    issueSession: jest.fn().mockResolvedValue({}),
  });
  const credentials = { email: "test@example.test", password: "fixture" };
  await expect(auth.login(credentials)).rejects.toThrow(UnauthorizedException);
  await auth.login(credentials);
  await auth.revokeSession(subject, randomUUID());
  const admin = new AccountStatusAdminController(auth);
  const actor = { user: { subject }, headers: {} } as never;
  await admin.changeStatus(subject, randomUUID(), { status: "ACTIVE" }, actor);
  expect(() =>
    admin.changeStatus(subject, "invalid", { status: "SUSPENDED" }, actor),
  ).toThrow(BadRequestException);
  await admin.changeStatus(
    subject,
    randomUUID(),
    { status: "SUSPENDED" },
    actor,
  );
  expect(runAccountMutation).toHaveBeenCalledTimes(3);
  expect(operations()).toEqual([
    ["ACCOUNT_LOGIN", "P1"],
    ["SESSION_REVOCATION", "P0"],
    ["ACCOUNT_SUSPENSION", "P0"],
  ]);
});

it("derives recovery from the stored block type, verified caller, audience and precise scope", async () => {
  const caller = {
    id: "profile-connections-service",
    audience: "auth-safety-ordering",
    scope: "safety:operations:inspect",
  };
  const row = {
    id: randomUUID(),
    callerServiceId: caller.id,
    operationType: "BLOCK",
  };
  const findUnique = jest
    .fn()
    .mockResolvedValueOnce({ ...row, operationType: "UNBLOCK" })
    .mockResolvedValue(row);
  const service = new SafetyOrderingService({
    safetyOperation: { findUnique },
  } as never);
  await service.getOperation(row.id, caller);
  await expect(
    service.getOperation(row.id, { ...caller, id: "other" }),
  ).rejects.toThrow(ForbiddenException);
  await service.getOperation(row.id, caller);
  blockWorkload(caller, "BLOCK", "request");
  blockWorkload({ ...caller, audience: "other" }, "BLOCK", "inspect");
  blockWorkload(
    { ...caller, scope: "safety:operations:request" },
    "BLOCK",
    "request",
  );
  expect(operations()).toEqual([
    ["REQUIRED_PROTECTIVE_RECOVERY", "P0"],
    ["PROFILE_BLOCK", "P0"],
  ]);
});

it("prepares immutable current SQL locally but revalidates config, nonce and each observation", async () => {
  const old = process.env;
  try {
    process.env = { ...old, AUTH_LOCAL_READS_V2: "true" };
    const { controller, sign, claim, query } = lifecycleFixture();
    const first = sign("HOME_PAGE_READ");
    await controller.current(first);
    await expect(controller.current(first)).rejects.toThrow(
      UnauthorizedException,
    );
    await controller.current(sign("HOME_PAGE_READ"));
    expect(query).toHaveBeenCalledTimes(2);
    const calls = query.mock.calls;
    expect(calls[0][0]).toMatchObject({ name: "auth-current-v3" });
    expect(calls[0][0]).toHaveProperty(
      "text",
      expect.stringContaining("public.auth_lifecycle_current"),
    );
    expect(calls[0][1]).toEqual([[subject]]);
    expect(claim).toHaveBeenCalledTimes(3);
    process.env.ACCOUNT_LIFECYCLE_KEYS = "{}";
    await expect(controller.current(sign())).rejects.toThrow();
    expect(query).toHaveBeenCalledTimes(2);
  } finally {
    process.env = old;
  }
});
