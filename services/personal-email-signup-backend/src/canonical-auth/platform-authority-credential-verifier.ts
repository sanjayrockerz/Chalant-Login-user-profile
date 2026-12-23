import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ConfigService } from "../config/config.service";
import { RedisService } from "../redis/redis.service";
import {
  PLATFORM_AUTHORITY_AUDIENCE,
  PLATFORM_AUTHORITY_SCOPE,
} from "./platform-authority.types";

const MAX_CLOCK_SKEW_SECONDS = 60;
const REPLAY_TTL_SECONDS = 125;
const REQUESTER_PATH =
  "/internal/v1/community/creator-authority/requester/observe";
const TARGETS_PATH = "/internal/v1/community/creator-authority/targets/observe";

export interface PlatformAuthorityHeaders {
  serviceId: string;
  keyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

export interface PlatformAuthorityCaller {
  id: string;
  audience: typeof PLATFORM_AUTHORITY_AUDIENCE;
  scope: typeof PLATFORM_AUTHORITY_SCOPE;
}

interface AuthorityClientConfiguration {
  protocolVersions: Array<"v1" | "v2">;
  keys: Record<string, string>;
  audiences: string[];
  scopes: string[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

@Injectable()
export class PlatformAuthorityCredentialVerifier {
  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {}

  async verify(
    body: unknown,
    headers: PlatformAuthorityHeaders,
    path: typeof REQUESTER_PATH | typeof TARGETS_PATH,
  ): Promise<PlatformAuthorityCaller> {
    const clients = this.config.get("AUTH_INTROSPECTION_CLIENTS") as Record<
      string,
      AuthorityClientConfiguration
    >;
    const client =
      typeof clients === "object" && clients !== null
        ? clients[headers.serviceId]
        : undefined;
    if (
      !client ||
      !client.protocolVersions?.includes("v2") ||
      typeof headers.keyId !== "string" ||
      !Object.prototype.hasOwnProperty.call(client.keys, headers.keyId) ||
      typeof client.keys[headers.keyId] !== "string"
    ) {
      throw new UnauthorizedException(
        "Invalid Auth authority service credential",
      );
    }
    if (
      !client.audiences.includes(PLATFORM_AUTHORITY_AUDIENCE) ||
      !client.scopes.includes(PLATFORM_AUTHORITY_SCOPE)
    ) {
      throw new ForbiddenException("Auth authority purpose is not allowed");
    }
    const timestampSeconds = Number(headers.timestamp);
    if (
      !/^\d{10}$/.test(headers.timestamp) ||
      !Number.isSafeInteger(timestampSeconds) ||
      Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) >
        MAX_CLOCK_SKEW_SECONDS ||
      !/^[A-Za-z0-9_-]{43}$/.test(headers.nonce) ||
      !/^[a-f0-9]{64}$/i.test(headers.signature)
    ) {
      throw new UnauthorizedException(
        "Invalid Auth authority service credential",
      );
    }

    const bodyDigest = createHash("sha256")
      .update(canonicalJson(body))
      .digest("hex");
    const canonical = JSON.stringify([
      2,
      timestampSeconds,
      headers.serviceId,
      "POST",
      path,
      "",
      headers.nonce,
      bodyDigest,
      PLATFORM_AUTHORITY_AUDIENCE,
      PLATFORM_AUTHORITY_SCOPE,
    ]);
    const expected = createHmac("sha256", client.keys[headers.keyId])
      .update(canonical)
      .digest();
    const received = Buffer.from(headers.signature, "hex");
    if (
      received.length !== expected.length ||
      !timingSafeEqual(received, expected)
    ) {
      throw new UnauthorizedException(
        "Invalid Auth authority service credential",
      );
    }

    const replayKey = `auth:platform-authority:v1:${headers.serviceId}:${headers.keyId}:${createHash("sha256").update(headers.nonce).digest("hex")}`;
    let reserved: string | null;
    try {
      reserved = await this.redis
        .getClient()
        .set(replayKey, "1", "EX", REPLAY_TTL_SECONDS, "NX");
    } catch {
      throw new ServiceUnavailableException(
        "Auth authority replay protection is unavailable",
      );
    }
    if (reserved !== "OK") {
      throw new UnauthorizedException("Auth authority request replay detected");
    }

    return {
      id: headers.serviceId,
      audience: PLATFORM_AUTHORITY_AUDIENCE,
      scope: PLATFORM_AUTHORITY_SCOPE,
    };
  }
}

export const PLATFORM_AUTHORITY_REQUESTER_PATH = REQUESTER_PATH;
export const PLATFORM_AUTHORITY_TARGETS_PATH = TARGETS_PATH;
