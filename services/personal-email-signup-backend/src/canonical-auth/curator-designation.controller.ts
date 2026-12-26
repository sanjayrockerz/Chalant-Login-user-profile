import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  Inject,
  Post,
} from "@nestjs/common";
import {
  CuratorDesignationService,
  validateDecision,
} from "./curator-designation.service";
import {
  CuratorTransitionRequest,
  InternalServiceCredentialVerifier,
} from "./internal-service-credential-verifier";

// No ordinary module imports this controller. A verified origin-specific issuer
// and owner lookup must both be supplied at composition time.
export const CURATOR_ISSUERS = Symbol("CURATOR_ISSUERS");

@Controller("internal/v2/auth/curator")
export class CuratorDesignationController {
  constructor(
    private readonly service: CuratorDesignationService,
    private readonly verifier: InternalServiceCredentialVerifier,
    @Inject(CURATOR_ISSUERS)
    private readonly issuers: ReadonlyMap<string, string>,
  ) {}

  @Post("ensure")
  @HttpCode(200)
  async ensure(
    @Body() body: CuratorTransitionRequest,
    @Headers("x-auth-service-id") serviceId: string,
    @Headers("x-auth-key-id") keyId: string,
    @Headers("x-auth-timestamp") timestamp: string,
    @Headers("x-auth-nonce") nonce: string,
    @Headers("x-auth-signature") signature: string,
  ) {
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !Number.isSafeInteger(body.deadline) ||
      typeof body.scope !== "string" ||
      typeof body.audience !== "string"
    )
      throw new BadRequestException();
    const { deadline, scope, audience, ...intent } = body;
    validateDecision(intent);
    if (!serviceId || this.issuers.get(intent.origin) !== serviceId)
      throw new ForbiddenException();
    await this.verifier.verifyCuratorTransition(
      { ...intent, scope, audience, deadline },
      { serviceId, keyId, timestamp, nonce, signature },
    );
    return this.service.ensure(intent, deadline);
  }
}
