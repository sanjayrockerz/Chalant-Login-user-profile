import { UnauthorizedException } from "@nestjs/common";
import { ExecutionContextHost } from "@nestjs/core/helpers/execution-context-host";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { toCanonicalUserId } from "../identity/identity.types";
import { AccountDeletionService } from "./account-deletion.service";
import { CanonicalAuthService } from "./canonical-auth.service";
import { RequestWithPrincipal } from "./canonical-auth.types";
import { AccountDeletionGuard } from "./account-deletion.guard";

describe("AccountDeletionGuard", () => {
  const subject = "00000000-0000-4000-8000-000000000011";
  const operationId = "00000000-0000-4000-8000-000000000012";
  const request: RequestWithPrincipal = {
    headers: {
      authorization: "Bearer signed-token",
      "idempotency-key": operationId,
    },
  };
  const context = new ExecutionContextHost([request]);
  const authenticateAccessTokenContext = jest.fn<
    ReturnType<CanonicalAuthService["authenticateAccessTokenContext"]>,
    Parameters<CanonicalAuthService["authenticateAccessTokenContext"]>
  >();
  const getAcceptedRetry = jest.fn<
    ReturnType<AccountDeletionService["getAcceptedRetry"]>,
    Parameters<AccountDeletionService["getAcceptedRetry"]>
  >();
  const verify = jest.fn();
  let guard: AccountDeletionGuard;

  beforeEach(async () => {
    request.user = undefined;
    request.sessionId = undefined;
    request.deletionRetrySubject = undefined;
    authenticateAccessTokenContext
      .mockReset()
      .mockRejectedValue(new UnauthorizedException());
    getAcceptedRetry.mockReset().mockResolvedValue({
      operationId,
      lifecycleRevision: "17",
      state: "CLEANUP_IN_PROGRESS",
    });
    verify.mockReset().mockReturnValue({
      sub: subject,
      sid: "00000000-0000-4000-8000-000000000013",
      typ: "canonical-access",
    });
    const module = await Test.createTestingModule({
      providers: [
        AccountDeletionGuard,
        {
          provide: CanonicalAuthService,
          useValue: { authenticateAccessTokenContext },
        },
        { provide: AccountDeletionService, useValue: { getAcceptedRetry } },
        { provide: JwtService, useValue: { verify } },
      ],
    }).compile();
    guard = module.get(AccountDeletionGuard);
  });

  it("permits only an exact retry of the irreversible deletion operation", async () => {
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(getAcceptedRetry).toHaveBeenCalledWith(subject, operationId);
    expect(request.deletionRetrySubject).toBe(subject);
    expect(request.user).toBeUndefined();
  });

  it("rejects a revoked token when the operation id does not match its tombstone", async () => {
    getAcceptedRetry.mockResolvedValue(null);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(request.deletionRetrySubject).toBeUndefined();
  });

  it("uses the normal active-session principal for a new deletion request", async () => {
    const principal = {
      subject: toCanonicalUserId(subject),
      accountStatus: "ACTIVE" as const,
      email: "person@example.test",
      username: "person",
      emailVerified: true,
    };
    authenticateAccessTokenContext.mockResolvedValue({
      principal,
      sessionId: "00000000-0000-4000-8000-000000000013",
      accessTokenExpiresAt: 1_900_000_000,
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toBe(principal);
    expect(request.deletionRetrySubject).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });
});
