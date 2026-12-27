/**
 * Phase 0 authentication quarantine.
 *
 * R3 does not yet have an authoritative identity implementation. This guard
 * therefore fails closed instead of accepting a token through a placeholder
 * validation path. Phase 1 must replace this seam with the approved identity
 * adapter and retain the same deny-by-default behavior for invalid sessions.
 */

import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { CanonicalAuthService } from "../canonical-auth/canonical-auth.service";
import { RequestWithPrincipal } from "../canonical-auth/canonical-auth.types";

// The handler opts in, never the bearer or a request field.
export const INDEPENDENT_CHECK = Symbol("independent-auth-check");

/**
 * JWT authentication guard
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(@Optional() private readonly sessions?: CanonicalAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.sessions) {
      throw new ServiceUnavailableException(
        "Canonical authentication is unavailable",
      );
    }
    const request = context.switchToHttp().getRequest<RequestWithPrincipal>();
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) {
      throw new UnauthorizedException("Authentication required");
    }
    const token = header.slice(7);
    const handler = context.getHandler?.();
    const sessionContext =
      handler && Reflect.getOwnMetadata(INDEPENDENT_CHECK, handler) === true
        ? await this.sessions.authenticateAccessTokenContext(
            token,
            "INDEPENDENT_AUTH_CHECK",
          )
        : await this.sessions.authenticateAccessTokenContext(token);
    request.user = sessionContext.principal;
    request.sessionId = sessionContext.sessionId;
    return true;
  }
}
