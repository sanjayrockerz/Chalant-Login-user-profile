import { generateKeyPairSync } from "crypto";
import * as jwt from "jsonwebtoken";
import { ConfigService } from "../config/config.service";
import { ProfilePairStateClient } from "./profile-pair-state.client";

describe("ProfilePairStateClient", () => {
  const subjectA = "11111111-1111-4111-8111-111111111111";
  const subjectB = "22222222-2222-4222-8222-222222222222";
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKey = keyPair.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const publicKey = keyPair.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();

  const config = {
    get: (key: string) =>
      ({
        PROFILE_PAIR_STATE_URL: "http://127.0.0.1:3100",
        PROFILE_PAIR_STATE_JWT_PRIVATE_KEY: privateKey,
        NODE_ENV: "test",
      })[key],
  } as ConfigService;

  function mockFetch(body: Record<string, unknown>) {
    return jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(Response.json(body));
  }

  it("uses a short-lived scoped Auth service JWT and validates the primary mapped pair response", async () => {
    const fetchMock = mockFetch({
      userA: subjectA,
      userB: subjectB,
      aBlockedB: false,
      bBlockedA: false,
      pairRevision: "12",
      readConsistency: "PRIMARY",
      mappingIdentityHash: "a".repeat(64),
    });
    const client = new ProfilePairStateClient(config, fetchMock);

    await expect(
      client.readPairState(subjectA, subjectB),
    ).resolves.toMatchObject({
      aBlockedB: false,
      bBlockedA: false,
      pairRevision: "12",
      readConsistency: "PRIMARY",
      mappingIdentityHash: "a".repeat(64),
    });

    const [url, request] = fetchMock.mock.calls[0];
    if (!(url instanceof URL)) throw new Error("Expected a URL request");
    expect(url.href).toBe(
      `http://127.0.0.1:3100/api/v1/internal/v1/blocks/pair-state?userA=${subjectA}&userB=${subjectB}`,
    );
    const authorization = new Headers(request.headers).get("authorization");
    expect(authorization).toMatch(/^Bearer /);
    const token = authorization.replace(/^Bearer /, "");
    const claims = jwt.verify(token, publicKey, {
      algorithms: ["RS256"],
      issuer: "chalant-service-auth",
      audience: "user-profile-social",
    });
    if (typeof claims === "string") throw new Error("Expected JWT claims");
    expect(claims).toMatchObject({
      sub: "auth-safety-ordering",
      act: subjectA,
      scope: ["blocks:state:read"],
    });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(60);
  });

  it("fails closed when Profile omits a verified identity mapping", async () => {
    const fetchMock = mockFetch({
      userA: subjectA,
      userB: subjectB,
      aBlockedB: false,
      bBlockedA: false,
      pairRevision: "12",
      readConsistency: "PRIMARY",
    });
    const client = new ProfilePairStateClient(config, fetchMock);

    await expect(client.readPairState(subjectA, subjectB)).rejects.toThrow();
  });

  it("uses the scoped history-visibility route and rejects any projection in its reply", async () => {
    const visibility = {
      userA: subjectA,
      userB: subjectB,
      visible: true,
      visibilityRevision: "a".repeat(64),
    };
    const fetchMock = mockFetch(visibility);
    const client = new ProfilePairStateClient(config, fetchMock);
    await expect(
      client.readHistoryVisibility(subjectA, subjectB),
    ).resolves.toStrictEqual(visibility);
    const [url, request] = fetchMock.mock.calls[0];
    if (!(url instanceof URL)) throw new Error("Expected a URL request");
    expect(url.pathname).toBe("/api/v1/internal/v1/blocks/history-visibility");
    expect([...url.searchParams]).toEqual([
      ["userA", subjectA],
      ["userB", subjectB],
    ]);
    const authorization = new Headers(request.headers).get("authorization");
    expect(authorization).toMatch(/^Bearer /);
    const token = authorization.replace(/^Bearer /, "");
    expect(
      jwt.verify(token, publicKey, {
        algorithms: ["RS256"],
        issuer: "chalant-service-auth",
        audience: "user-profile-social",
      }),
    ).toMatchObject({
      sub: "auth-safety-ordering",
      act: subjectA,
      scope: ["profiles:history-visibility:read"],
    });
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...visibility, displayName: "synthetic" }),
    );
    await expect(
      client.readHistoryVisibility(subjectA, subjectB),
    ).rejects.toThrow("history-visibility response is invalid");
  });
});
