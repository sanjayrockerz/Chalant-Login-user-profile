import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createHash, createHmac } from "crypto";
import { ConfigService } from "../config/config.service";
import { RedisService } from "../redis/redis.service";
import { CanonicalAuthService } from "./canonical-auth.service";
import { InternalServiceCredentialVerifier } from "./internal-service-credential-verifier";
import { InternalTokenValidationController } from "./internal-token-validation.controller";

const serviceId = "community-service";
const keyId = "community-key-v1";
const secret = "community-service-auth-secret-for-tests-32-bytes";
const path = "/internal/v1/auth/token/validate";
const token = "canonical-user-access-token";
const body = {
  token,
  audience: "community-api",
  scope: "auth:token:validate",
};

function signRequest(nowSeconds = Math.floor(Date.now() / 1000)) {
  const canonical = JSON.stringify([
    nowSeconds,
    serviceId,
    "POST",
    path,
    body.audience,
    body.scope,
    body.token,
  ]);
  return {
    serviceId,
    keyId,
    timestamp: String(nowSeconds),
    signature: createHmac("sha256", secret).update(canonical).digest("hex"),
  };
}

function invoke(
  controller: InternalTokenValidationController,
  requestBody: typeof body,
  headers: ReturnType<typeof signRequest>,
) {
  return controller.validate(
    requestBody,
    headers.serviceId,
    headers.keyId,
    headers.timestamp,
    headers.signature,
  );
}

type AuthMock = jest.Mocked<
  Pick<
    CanonicalAuthService,
    "authenticateAccessTokenContext" | "authenticateChatAccessTokenContext"
  >
>;

async function createController(
  auth: AuthMock,
  config: { get: (key: string) => unknown },
) {
  const module = await Test.createTestingModule({
    controllers: [InternalTokenValidationController],
    providers: [
      InternalServiceCredentialVerifier,
      { provide: CanonicalAuthService, useValue: auth },
      { provide: ConfigService, useValue: config },
      {
        provide: RedisService,
        useValue: {
          getClient: () => ({ set: jest.fn().mockResolvedValue("OK") }),
        },
      },
    ],
  }).compile();
  return module.get(InternalTokenValidationController);
}

describe("InternalTokenValidationController", () => {
  let controller: InternalTokenValidationController;
  let auth: AuthMock;

  beforeEach(async () => {
    auth = {
      authenticateAccessTokenContext: jest.fn().mockResolvedValue({
        principal: {
          subject: "9b2c5d6e-1a5f-4cc4-9be3-5d8c5268b114",
          accountStatus: "ACTIVE",
          email: "private@example.test",
          username: "private-name",
          emailVerified: true,
        },
        sessionId: "871bb1fc-3fc5-4aec-8a61-9d57c93c591c",
        accessTokenExpiresAt: 1_900_000_000,
      }),
      authenticateChatAccessTokenContext: jest.fn().mockResolvedValue({
        principal: {
          subject: "9b2c5d6e-1a5f-4cc4-9be3-5d8c5268b114",
          accountStatus: "ACTIVE",
          email: "private@example.test",
          username: "private-name",
          emailVerified: true,
        },
        sessionId: "871bb1fc-3fc5-4aec-8a61-9d57c93c591c",
        tokenId: "d94b40c7-33e6-41e7-89ad-22b3a1c81629",
        accessTokenIssuedAt: 1_800_000_000,
        accessTokenExpiresAt: 1_900_000_000,
      }),
    };
    const config = {
      get: jest.fn((key: string) =>
        key === "AUTH_INTROSPECTION_CLIENTS"
          ? {
              [serviceId]: {
                keys: { [keyId]: secret },
                protocolVersions: ["v1", "v2"],
                audiences: [body.audience],
                scopes: [body.scope],
              },
            }
          : undefined,
      ),
    };
    controller = await createController(auth, config);
  });

  it("returns only the verified canonical principal and scoped caller context", async () => {
    const result = await invoke(controller, body, signRequest());

    expect(result).toEqual({
      contractVersion: 1,
      subject: "9b2c5d6e-1a5f-4cc4-9be3-5d8c5268b114",
      sessionId: "871bb1fc-3fc5-4aec-8a61-9d57c93c591c",
      accountStatus: "ACTIVE",
      emailVerified: true,
      accessTokenExpiresAt: 1_900_000_000,
      service: {
        id: serviceId,
        audience: body.audience,
        scope: body.scope,
      },
    });
    expect(result).not.toHaveProperty("email");
    expect(result).not.toHaveProperty("username");
    expect(result).not.toHaveProperty("token");
    expect(auth.authenticateAccessTokenContext).toHaveBeenCalledWith(token);
  });

  it("rejects an audience not explicitly allowed for the caller", async () => {
    await expect(
      invoke(controller, { ...body, audience: "messaging-api" }, signRequest()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(auth.authenticateAccessTokenContext).not.toHaveBeenCalled();
  });

  it("rejects a scope not explicitly allowed for the caller", async () => {
    await expect(
      invoke(controller, { ...body, scope: "auth:admin" }, signRequest()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(auth.authenticateAccessTokenContext).not.toHaveBeenCalled();
  });

  it("rejects an altered or forged service signature", async () => {
    const headers = signRequest();
    headers.signature = "0".repeat(64);
    await expect(invoke(controller, body, headers)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(auth.authenticateAccessTokenContext).not.toHaveBeenCalled();
  });

  it("rejects prototype property names as service identities", async () => {
    for (const serviceName of ["constructor", "toString", "__proto__"]) {
      const headers = signRequest();
      headers.serviceId = serviceName;
      await expect(invoke(controller, body, headers)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
    expect(auth.authenticateAccessTokenContext).not.toHaveBeenCalled();
  });

  it("rejects stale service credentials without validating the user token", async () => {
    await expect(
      invoke(controller, body, signRequest(Math.floor(Date.now() / 1000) - 61)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(auth.authenticateAccessTokenContext).not.toHaveBeenCalled();
  });

  it("preserves authentication denial for an invalid or expired end-user token", async () => {
    auth.authenticateAccessTokenContext.mockRejectedValue(
      new UnauthorizedException("Invalid access token"),
    );
    await expect(
      invoke(controller, body, signRequest()),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("routes Chat audience v2 validation to Auth-owned Chat token verification", async () => {
    const chatBody = {
      token: "auth-issued-chat-jwt",
      audience: "chat-backend",
      scope: "auth:token:validate",
    };
    const chatKeyId = "chat-key-v1";
    const chatSecret = "chat-service-secret-for-v2-tests-32-bytes";
    const chatServiceId = "chat-backend-service";
    const now = Math.floor(Date.now() / 1000);
    const nonce = "A".repeat(43);
    const canonicalBody = JSON.stringify(chatBody);
    const bodyDigest = createHash("sha256").update(canonicalBody).digest("hex");
    const canonical = JSON.stringify([
      2,
      now,
      chatServiceId,
      "POST",
      "/internal/v2/auth/token/validate",
      "",
      nonce,
      bodyDigest,
      chatBody.audience,
      chatBody.scope,
    ]);
    const headers = {
      serviceId: chatServiceId,
      keyId: chatKeyId,
      timestamp: String(now),
      nonce,
      signature: createHmac("sha256", chatSecret)
        .update(canonical)
        .digest("hex"),
    };
    const config = {
      get: jest.fn((key: string) =>
        key === "AUTH_INTROSPECTION_CLIENTS"
          ? {
              [chatServiceId]: {
                protocolVersions: ["v2"],
                keys: { [chatKeyId]: chatSecret },
                audiences: ["chat-backend"],
                scopes: ["auth:token:validate"],
              },
            }
          : undefined,
      ),
    };
    const chatController = await createController(auth, config);
    const result = await chatController.validateV2(
      chatBody,
      headers.serviceId,
      headers.keyId,
      headers.timestamp,
      headers.nonce,
      headers.signature,
    );
    expect(auth.authenticateChatAccessTokenContext).toHaveBeenCalledWith(
      chatBody.token,
    );
    expect(auth.authenticateAccessTokenContext).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      contractVersion: 2,
      tokenId: "d94b40c7-33e6-41e7-89ad-22b3a1c81629",
      accessTokenIssuedAt: 1_800_000_000,
      service: { id: chatServiceId, audience: "chat-backend" },
    });
  });
});

it("binds a bounded activity check to Profile, purpose, ordered references and route", async () => {
  const id = "user-profile-service",
    audience = "profile-information",
    scope = "auth:activity:sessions";
  const check = {
    subject: "11111111-1111-4111-8111-111111111111",
    revision: 1,
    sessions: ["22222222-2222-4222-8222-222222222222"],
    audience,
    scope,
  };
  const time = Math.floor(Date.now() / 1000),
    nonce = "x".repeat(43);
  const digest = createHash("sha256")
    .update(JSON.stringify(check))
    .digest("hex");
  const signature = createHmac("sha256", secret)
    .update(
      JSON.stringify([
        2,
        time,
        id,
        "POST",
        "/internal/v2/auth/activity/sessions",
        "",
        nonce,
        digest,
        audience,
        scope,
      ]),
    )
    .digest("hex");
  const activitySessions = jest.fn().mockResolvedValue([true]);
  const provider = {
    authenticateAccessTokenContext: jest.fn(),
    authenticateChatAccessTokenContext: jest.fn(),
    activitySessions,
  };
  const controller = await createController(provider, {
    get: () => ({
      [id]: {
        protocolVersions: ["v2"],
        keys: { [keyId]: secret },
        audiences: [audience],
        scopes: [scope],
      },
    }),
  });
  const run = (data = check, caller = id) =>
    controller.activity(data, caller, keyId, String(time), nonce, signature);
  await expect(run()).resolves.toMatchObject({ eligible: [true] });
  await expect(run({ ...check, revision: 2 })).rejects.toThrow(
    UnauthorizedException,
  );
  await expect(run(check, "realtime")).rejects.toThrow(ForbiddenException);
  await expect(
    run({ ...check, sessions: Array<string>(17).fill(check.sessions[0]) }),
  ).rejects.toThrow();
  expect(activitySessions).toHaveBeenCalledTimes(1);
});
