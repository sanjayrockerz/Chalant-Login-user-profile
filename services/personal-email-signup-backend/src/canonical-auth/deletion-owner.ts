import { Client } from "pg";

// Keep the same coalescing key as the legacy worker. Session ownership dies
// with this dedicated connection. Only durable SOC ownership authorizes commit.
export async function withDeletionOwner<T>(
  subject: string,
  prepare: () => Promise<T>,
): Promise<T | undefined> {
  const connectionString = process.env.DATABASE_URL_AUTH;
  if (!connectionString || new URL(connectionString).hostname !== "127.0.0.1")
    throw Error("Missing isolated lifecycle database");
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 1500,
    statement_timeout: 1500,
  });
  client.on("error", () => {
    /* SOC still owns the operation after connection loss */
  });
  try {
    await client.connect();
    const { rows } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1,684202611)) AS acquired",
      ["auth-account-deletion:" + subject],
    );
    if (rows[0]?.acquired) return await prepare();
  } finally {
    await client.end();
  }
}
