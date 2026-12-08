/** Database handle shared by node-postgres (service) and PGlite (tests). */
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Non-sensitive connection pool counters exposed on /health. */
export interface DbPoolMetrics {
  total: number;
  idle: number;
  waiting: number;
}

export function createDb(url: string): {
  db: Db;
  close: () => Promise<void>;
  poolMetrics: () => DbPoolMetrics;
} {
  // Remote databases need TLS explicitly (a tunneled connection can otherwise fail or
  // run without it); the timeouts turn a hung connection into an error instead of a
  // request that never finishes. Loopback hosts and explicit `sslmode=disable`
  // (e.g. an isolated Docker network Postgres in CI) do not require TLS.
  let local = /(^|\/\/|@)(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(url);
  let sslDisabled = false;
  try {
    const parsed = new URL(url);
    local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname);
    sslDisabled = parsed.searchParams.get("sslmode") === "disable";
  } catch {
    sslDisabled = /(?:[?&])sslmode=disable(?:&|$)/.test(url);
  }
  const pool = new pg.Pool({
    connectionString: url,
    ssl: local || sslDisabled ? undefined : { rejectUnauthorized: true },
    max: 10,
    connectionTimeoutMillis: 10_000,
  });
  return {
    db: drizzle(pool, { schema }),
    close: () => pool.end(),
    poolMetrics: () => ({
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
    }),
  };
}
