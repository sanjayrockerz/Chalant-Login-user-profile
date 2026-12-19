import { Prisma, type OutboxEvent } from "@prisma/client";
import type { PrismaService } from "../../prisma/prisma.module";

export const PROVISION = "chat.profile.provision.v1";
export const CHAT_LIFECYCLE = "chat.account.lifecycle.v1";

type Claimed = Pick<OutboxEvent, "id" | "eventType" | "payload" | "attempts">;

// Filter by causal readiness *before* taking the oldest due event. A retry or
// live lease blocks its own successors even when that predecessor isn't due.
// Never skip locked rows in the predecessor check. Only skip competing claims.
export async function claimOutboxEvent(
  db: PrismaService,
  eventType: string,
  now: Date,
  leaseMs: number,
  token: string,
): Promise<Claimed | undefined> {
  const rows = await db.$queryRaw<Claimed[]>(
    outboxClaimQuery(eventType, now, leaseMs, token),
  );
  return rows[0];
}

export function outboxClaimQuery(
  eventType: string,
  now: Date,
  leaseMs: number,
  token: string,
) {
  const causalTypes =
    eventType === PROVISION || eventType === CHAT_LIFECYCLE
      ? [PROVISION, CHAT_LIFECYCLE]
      : [eventType];
  const staleBefore = new Date(now.getTime() - leaseMs);
  return Prisma.sql`
    WITH candidate AS (
      SELECT e.id
      FROM chat_profile_provisioning_outbox e
      WHERE e.event_type = ${eventType}
        AND e.delivered_at IS NULL AND e.terminal_at IS NULL
        AND e.next_attempt_at <= ${now}
        AND (e.claimed_at IS NULL OR e.claimed_at < ${staleBefore})
        AND NOT EXISTS (
          SELECT FROM chat_profile_provisioning_outbox prior
          WHERE prior.aggregate_id = e.aggregate_id
            AND prior.delivered_at IS NULL AND prior.terminal_at IS NULL
            AND prior.event_type IN (${Prisma.join(causalTypes)})
            AND (prior.created_at, prior.id) < (e.created_at, e.id)
        )
      ORDER BY e.created_at, e.id
      LIMIT 1 FOR UPDATE OF e SKIP LOCKED
    )
    UPDATE chat_profile_provisioning_outbox target
    SET claimed_at = ${now}, claim_token = ${token}::uuid, attempts = target.attempts + 1
    FROM candidate
    WHERE target.id = candidate.id
    RETURNING target.id, target.event_type AS "eventType", target.payload, target.attempts
  `;
}
