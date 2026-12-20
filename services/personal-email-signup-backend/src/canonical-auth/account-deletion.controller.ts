import {
  ConflictException,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpStatus,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { AccountDeletionGuard } from "./account-deletion.guard";
import { AccountDeletionService } from "./account-deletion.service";
import { RequestWithPrincipal } from "./canonical-auth.types";

@Controller("auth")
export class AccountDeletionController {
  constructor(private readonly deletion: AccountDeletionService) {}

  @Delete("me")
  @UseGuards(AccountDeletionGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async requestDeletion(
    @Req() request: RequestWithPrincipal,
    @Headers("idempotency-key") operationId?: string,
  ) {
    if (request.deletionRetrySubject) {
      return this.deletion.requestDeletion(
        request.deletionRetrySubject,
        operationId ?? "",
      );
    }
    if (!request.user || !request.sessionId)
      throw new UnauthorizedException("Authentication required");
    // New voluntary requests must use restricted account management. Keeping
    // this closed even when v3 is off prevents a fallback to early prepare.
    throw new ConflictException("Use scheduled account deletion");
  }
}
