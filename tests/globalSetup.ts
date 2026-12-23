import pg from "pg";

// Runs once before all tests: wipe the test database and apply all migrations fresh.
export async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5432/tomato_test?host=/tmp";
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await client.end();

  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: url,
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6379/1",
    JWT_SECRET: "test-secret-test-secret-test-secret-123",
  });
  const { migrate } = await import("../src/db/migrate.js");
  const { pool } = await import("../src/db/pool.js");
  const { redis } = await import("../src/lib/redis.js");
  await migrate();
  await redis.flushdb();
  await pool.end();
  redis.disconnect();
}
