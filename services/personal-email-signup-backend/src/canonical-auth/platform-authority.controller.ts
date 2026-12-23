import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from "@nestjs/common";
import { Request } from "express";
import { PlatformAuthorityService } from "./platform-authority.service";
import {
  PLATFORM_AUTHORITY_VERSION,
  AuthorityRequestBinding,
} from "./platform-authority.types";
import {
  PlatformAuthorityCredentialVerifier,
  PLATFORM_AUTHORITY_REQUESTER_PATH,
  PLATFORM_AUTHORITY_TARGETS_PATH,
} from "./platform-authority-credential-verifier";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_DIGEST = /^[a-f0-9]{64}$/;
const COMMON_FIELDS = [
  "contractVersion",
  "providerVersion",
  "action",
  "audience",
  "scope",
  "requestAttemptId",
  "actorAuthSubject",
  "scopeDigest",
  "intentDigest",
  "deadlineUnixMs",
];

function requireExactFields(
  value: unknown,
  fields: string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    fields.some((field) => !Object.prototype.hasOwnProperty.call(value, field))
  ) {
    throw new BadRequestException("Invalid Auth authority request");
  }
  return value as Record<string, unknown>;
}

function parseRequest(
  input: unknown,
  action: AuthorityRequestBinding["action"],
  target: boolean,
): AuthorityRequestBinding {
  if (Buffer.byteLength(JSON.stringify(input ?? null), "utf8") > 32_768) {
    throw new BadRequestException(
      "Auth authority request exceeds its byte limit",
    );
  }
  const body = requireExactFields(input, [
    ...COMMON_FIELDS,
    ...(target ? ["targetAuthSubjects"] : []),
  ]);
  if (
    body.contractVersion !== 1 ||
    body.providerVersion !== PLATFORM_AUTHORITY_VERSION ||
    body.action !== action ||
    body.audience !== "community-creator-authority" ||
    body.scope !== "community.creator_discovery.authority.observe" ||
    typeof body.requestAttemptId !== "string" ||
    !UUID.test(body.requestAttemptId) ||
    typeof body.actorAuthSubject !== "string" ||
    !UUID.test(body.actorAuthSubject) ||
    typeof body.scopeDigest !== "string" ||
    !HEX_DIGEST.test(body.scopeDigest) ||
    typeof body.intentDigest !== "string" ||
    !HEX_DIGEST.test(body.intentDigest) ||
    typeof body.deadlineUnixMs !== "number" ||
    !Number.isSafeInteger(body.deadlineUnixMs) ||
    body.deadlineUnixMs <= Date.now() ||
    body.deadlineUnixMs > Date.now() + 5_000
  ) {
    throw new BadRequestException("Invalid Auth authority request");
  }
  if (target) {
    const subjects = body.targetAuthSubjects;
    if (
      !Array.isArray(subjects) ||
      subjects.length === 0 ||
      subjects.length > 100 ||
      subjects.some(
        (subject) => typeof subject !== "string" || !UUID.test(subject),
      ) ||
      subjects.some(
        (subject, index) =>
          index > 0 && String(subject) <= String(subjects[index - 1]),
      )
    ) {
      throw new BadRequestException("Invalid or noncanonical Auth target set");
    }
  }
  return body as unknown as AuthorityRequestBinding;
}

@Controller("internal/v1/community/creator-authority")
export class PlatformAuthorityController {
  constructor(
    private readonly authority: PlatformAuthorityService,
    private readonly credentials: PlatformAuthorityCredentialVerifier,
  ) {}

  @Post("requester/observe")
  @HttpCode(HttpStatus.OK)
  async observeRequester(
    @Body() input: unknown,
    @Req() request: Request,
    @Headers("x-auth-service-id") serviceId: string,
    @Headers("x-auth-key-id") keyId: string,
    @Headers("x-auth-timestamp") timestamp: string,
    @Headers("x-auth-nonce") nonce: string,
    @Headers("x-auth-signature") signature: string,
  ) {
    const body = parseRequest(input, "REQUESTER_AUTHORITY_OBSERVE", false);
    await this.credentials.verify(
      body,
      { serviceId, keyId, timestamp, nonce, signature },
      PLATFORM_AUTHORITY_REQUESTER_PATH,
    );
    if (request.aborted) throw new BadRequestException("Request was cancelled");
    const result = await this.authority.observeRequester(body);
    if (request.aborted) throw new BadRequestException("Request was cancelled");
    return result;
  }

  @Post("targets/observe")
  @HttpCode(HttpStatus.OK)
  async observeTargets(
    @Body() input: unknown,
    @Req() request: Request,
    @Headers("x-auth-service-id") serviceId: string,
    @Headers("x-auth-key-id") keyId: string,
    @Headers("x-auth-timestamp") timestamp: string,
    @Headers("x-auth-nonce") nonce: string,
    @Headers("x-auth-signature") signature: string,
  ) {
    const body = parseRequest(input, "TARGET_AUTHORITY_OBSERVE", true);
    await this.credentials.verify(
      body,
      { serviceId, keyId, timestamp, nonce, signature },
      PLATFORM_AUTHORITY_TARGETS_PATH,
    );
    if (request.aborted) throw new BadRequestException("Request was cancelled");
    const result = await this.authority.observeTargets(body);
    if (request.aborted) throw new BadRequestException("Request was cancelled");
    return result;
  }
}
