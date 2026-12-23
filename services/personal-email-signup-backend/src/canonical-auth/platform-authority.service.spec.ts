import {
  GatewayTimeoutException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.module";
import { PlatformAuthorityService } from "./platform-authority.service";
import { AuthorityRequestBinding } from "./platform-authority.types";

const actor = "10000000-0000-4000-8000-000000000001";
const target = "20000000-0000-4000-8000-000000000001";

function row(subject: string, changes: Partial<Record<string, unknown>> = {}) {
  return {
    observed_at: new Date("2026-12-22T00:00:00.000Z"),
    auth_subject: subject,
    user_exists: true,
    account_status: "ACTIVE",
    account_status_revision: 4,
    email_verified: true,
    lifecycle_revision: "7",
    lifecycle_status: "ACTIVE",
    lifecycle_suspended: false,
    lifecycle_disabled: false,
    lifecycle_eligible: true,
    tombstone_revision: null,
    designation_facts: {},
    pending_account_fences: [],
    ...changes,
  };
}

function binding(
  action: AuthorityRequestBinding["action"],
  values: Partial<AuthorityRequestBinding> = {},
): AuthorityRequestBinding {
  return {
    contractVersion: 1,
    providerVersion: "auth-platform-authority/1.0.0",
    action,
    audience: "community-creator-authority",
    scope: "community.creator_discovery.authority.observe",
    requestAttemptId: "30000000-0000-4000-8000-000000000001",
    actorAuthSubject: actor,
    scopeDigest: "a".repeat(64),
    intentDigest: "b".repeat(64),
    deadlineUnixMs: Date.now() + 4_000,
    ...values,
  };
}

function serviceWithRows(rows: unknown[]) {
  const observedAt = new Date();
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue(
      rows.map((value) => ({
        ...(value as object),
        observed_at: observedAt,
      })),
    ),
  };
  const db = {
    $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
      Promise.resolve(callback(tx)),
    ),
  };
  return {
    service: new PlatformAuthorityService(db as unknown as PrismaService),
    tx,
    db,
  };
}

describe("PlatformAuthorityService", () => {
  it("authorizes only a current Curator designation on an eligible Auth account", async () => {
    const { service } = serviceWithRows([
      row(actor, {
        designation_facts: {
          CURATOR: { state: "CURRENT", revision: "3" },
        },
      }),
    ]);

    const result = await service.observeRequester(
      binding("REQUESTER_AUTHORITY_OBSERVE"),
    );

    expect(result.outcome).toBe("AUTHORIZED");
    expect(result.requester).toMatchObject({
      accountEligibility: "ELIGIBLE",
      curatorDesignation: "CURRENT",
      designationRevision: "3",
    });
  });

  it("keeps Creator designation independent from account eligibility", async () => {
    const { service } = serviceWithRows([
      row(actor, {
        designation_facts: {
          CURATOR: { state: "CURRENT", revision: "1" },
        },
      }),
      row(target),
    ]);

    const result = await service.observeTargets(
      binding("TARGET_AUTHORITY_OBSERVE", {
        targetAuthSubjects: [target],
      }),
    );

    expect(result).toMatchObject({ outcome: "COMPLETE", complete: true });
    expect(result.targets).toEqual([
      expect.objectContaining({
        authSubject: target,
        accountEligibility: "ELIGIBLE",
        creatorDesignation: "ABSENT",
      }),
    ]);
  });

  it("preserves the exact target set when the requester is also one requested subject", async () => {
    const { service, tx } = serviceWithRows([
      row(actor, {
        designation_facts: {
          CURATOR: { state: "CURRENT", revision: "3" },
          CREATOR: { state: "CURRENT", revision: "2" },
        },
      }),
    ]);

    const result = await service.observeTargets(
      binding("TARGET_AUTHORITY_OBSERVE", {
        targetAuthSubjects: [actor],
      }),
    );

    expect(result.outcome).toBe("COMPLETE");
    expect(result.targets).toEqual([
      expect.objectContaining({
        authSubject: actor,
        accountEligibility: "ELIGIBLE",
        creatorDesignation: "CURRENT",
      }),
    ]);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("denies target disclosure when the requesting platform Curator is not current", async () => {
    const { service } = serviceWithRows([
      row(actor),
      row(target, {
        designation_facts: {
          CREATOR: { state: "CURRENT", revision: "2" },
        },
      }),
    ]);

    const result = await service.observeTargets(
      binding("TARGET_AUTHORITY_OBSERVE", {
        targetAuthSubjects: [target],
      }),
    );

    expect(result).toMatchObject({
      outcome: "DENIED",
      complete: false,
      coveredCount: 0,
      targets: [],
    });
  });

  it("fails closed when Auth account and lifecycle source summaries conflict", async () => {
    const { service } = serviceWithRows([
      row(actor, {
        account_status: "ACTIVE",
        lifecycle_suspended: true,
        lifecycle_eligible: false,
        designation_facts: {
          CURATOR: { state: "CURRENT", revision: "1" },
        },
      }),
    ]);

    const result = await service.observeRequester(
      binding("REQUESTER_AUTHORITY_OBSERVE"),
    );

    expect(result.outcome).toBe("CONFLICT");
    expect(result.requester.accountEligibility).toBe("CONFLICT");
  });

  it("returns unresolved for an unknown subject and never infers eligibility", async () => {
    const { service } = serviceWithRows([
      row(target, {
        user_exists: false,
        account_status: null,
        account_status_revision: null,
        email_verified: null,
        lifecycle_revision: null,
        lifecycle_status: null,
        lifecycle_suspended: null,
        lifecycle_disabled: null,
        lifecycle_eligible: null,
        designation_facts: {},
      }),
    ]);

    const result = await service.observeRequester(
      binding("REQUESTER_AUTHORITY_OBSERVE", { actorAuthSubject: target }),
    );

    expect(result.outcome).toBe("UNRESOLVED");
    expect(result.requester.accountEligibility).toBe("UNRESOLVED");
  });

  it("returns no positive authority when the PostgreSQL source fails", async () => {
    const db = {
      $transaction: jest.fn().mockRejectedValue(new Error("fixture outage")),
    };
    const service = new PlatformAuthorityService(
      db as unknown as PrismaService,
    );

    await expect(
      service.observeRequester(binding("REQUESTER_AUTHORITY_OBSERVE")),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("rejects an observation that completes after its request deadline", async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [
          row(actor, {
            designation_facts: {
              CURATOR: { state: "CURRENT", revision: "1" },
            },
          }),
        ];
      }),
    };
    const db = {
      $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
        Promise.resolve(callback(tx)),
      ),
    };
    const service = new PlatformAuthorityService(
      db as unknown as PrismaService,
    );

    await expect(
      service.observeRequester(
        binding("REQUESTER_AUTHORITY_OBSERVE", {
          deadlineUnixMs: Date.now() + 5,
        }),
      ),
    ).rejects.toBeInstanceOf(GatewayTimeoutException);
  });
});
