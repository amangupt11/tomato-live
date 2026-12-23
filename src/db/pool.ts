import pg from "pg";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

// Return numeric columns (like orders.total) as JS numbers, not strings.
// Safe here: money is stored with 2 decimals and stays far below 2^53.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on("error", (err) => logger.error({ err }, "Postgres pool error"));

export type Db = pg.Pool | pg.PoolClient;

/** Run `fn` inside one transaction. Commits on success, rolls back on any error. */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
