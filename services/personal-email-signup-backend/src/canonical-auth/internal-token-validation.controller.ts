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
import type { Request } from "express";
import { verifiedWorkload, requireLiveRead } from "./auth-workload";
import { CanonicalAuthService } from "./canonical-auth.service";
import {
  ActivityCheck,
  InternalServiceCredentialVerifier,
  TokenValidationRequest,
  TokenValidationRequestV2,
} from "./internal-service-credential-verifier";

@Controller("internal")
export class InternalTokenValidationController {
  constructor(
    private readonly auth: CanonicalAuthService,
    private readonly credentials: InternalServiceCredentialVerifier,
  ) {}

  @Post("v1/auth/token/validate")
  @HttpCode(HttpStatus.OK)
  async validate(
    @Body() body: TokenValidationRequest,
    @Headers("x-auth-service-id") serviceId: string,
    @Headers("x-auth-key-id") keyId: string,
    @Headers("x-auth-timestamp") timestamp: string,
    @Headers("x-auth-signature") signature: string,
  ) {
    if (
      !body ||
      typeof body.token !== "string" ||
      body.token.length === 0 ||
      body.token.length > 8192 ||
      body.token.trim() !== body.token ||
      typeof body.audience !== "string" ||
      typeof body.scope !== "string"
    ) {
      throw new BadRequestException("Invalid token validation request");
    }

    const service = this.credentials.verify(body, {
      serviceId,
      keyId,
      timestamp,
      signature,
    });
    const verified = await this.auth.authenticateAccessTokenContext(body.token);

    return {
      contractVersion: 1 as const,
      subject: verified.principal.subject,
      sessionId: verified.sessionId,
      accountStatus: verified.principal.accountStatus,
      emailVerified: verified.principal.emailVerified,
      accessTokenExpiresAt: verified.accessTokenExpiresAt,
      service,
    };
  }

  @Post("v2/auth/token/validate")
  @HttpCode(HttpStatus.OK)
  async validateV2(
    @Body() body: TokenValidationRequestV2,
    @Headers("x-auth-service-id") serviceId: string,
    @Headers("x-auth-key-id") keyId: string,
    @Headers("x-auth-timestamp") timestamp: string,
    @Headers("x-auth-nonce") nonce: string,
    @Headers("x-auth-signature") signature: string,
    @Req() request?: Request,
  ) {
    if (
      !body ||
      typeof body.token !== "string" ||
      body.token.length === 0 ||
      body.token.length > 8192 ||
      body.token.trim() !== body.token ||
      typeof body.audience !== "string" ||
      typeof body.scope !== "string" ||
      Object.keys(body).some(
        (key) => !["token", "audience", "scope", "workload"].includes(key),
      )
    ) {
      throw new BadRequestException("Invalid token validation request");
    }

    const service = await this.credentials.verifyV2(body, {
      serviceId,
      keyId,
      timestamp,
      nonce,
      signature,
    });
    const workload = verifiedWorkload(
      { surface: "token-v2", caller: service },
      body.workload,
      request,
    );
    const verified =
      body.audience === "chat-backend"
        ? await this.auth.authenticateChatAccessTokenContext(body.token)
        : await this.auth.authenticateAccessTokenContext(body.token);
    requireLiveRead(workload, request);

    return {
      contractVersion: 2 as const,
      subject: verified.principal.subject,
      sessionId: verified.sessionId,
      accountStatus: verified.principal.accountStatus,
      emailVerified: verified.principal.emailVerified,
      accessTokenExpiresAt: verified.accessTokenExpiresAt,
      ...("tokenId" in verified ? { tokenId: verified.tokenId } : {}),
      ...("accessTokenIssuedAt" in verified
        ? { accessTokenIssuedAt: verified.accessTokenIssuedAt }
        : {}),
      service,
    };
  }

  @Post("v2/auth/activity/sessions")
  @HttpCode(HttpStatus.OK)
  async activity(
    @Body() body: ActivityCheck,
    @Headers("x-auth-service-id") serviceId: string,
    @Headers("x-auth-key-id") keyId: string,
    @Headers("x-auth-timestamp") timestamp: string,
    @Headers("x-auth-nonce") nonce: string,
    @Headers("x-auth-signature") signature: string,
  ) {
    const uuid = (s: unknown) =>
      typeof s === "string" &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
    if (
      !body ||
      Object.keys(body).sort().join() !==
        "audience,revision,scope,sessions,subject" ||
      !uuid(body.subject) ||
      !Number.isSafeInteger(body.revision) ||
      body.revision < 1 ||
      !Array.isArray(body.sessions) ||
      !body.sessions.length ||
      body.sessions.length > 16 ||
      !body.sessions.every(uuid) ||
      new Set(body.sessions).size !== body.sessions.length
    )
      throw new BadRequestException();
    await this.credentials.verifyActivity(body, {
      serviceId,
      keyId,
      timestamp,
      nonce,
      signature,
    });
    const { subject, revision, sessions } = body;
    const eligible = await this.auth.activitySessions(
      subject,
      revision,
      sessions,
    );
    return { version: 1, subject, revision, sessions, eligible };
  }
}
