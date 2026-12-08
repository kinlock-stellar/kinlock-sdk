import type { FastifyInstance } from "fastify";
import { readCursorRow } from "../../ingest/cursor.js";
import type { ApiDeps } from "../http.js";
import type { HealthResponse } from "../schemas.js";

const DEFAULT_DB_READY_TIMEOUT_MS = 2_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("db_readiness_timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * GET /health: DB readiness, pool metrics, and indexer lag against the chain tip.
 * Roadmap M2-12 / M2-15.
 * 200 when DB is reachable and lag is within `maxLagLedgers`, 503 when unhealthy,
 * lagging, or when the chain tip can't be read.
 */
export function healthRoutes({
  db,
  latestLedger,
  maxLagLedgers,
  poolMetrics,
  dbReadyTimeoutMs = DEFAULT_DB_READY_TIMEOUT_MS,
}: ApiDeps) {
  return async (app: FastifyInstance): Promise<void> => {
    app.get("/health", async (_req, reply) => {
      const readPool = () => (poolMetrics ? poolMetrics() : null);

      let cursor: Awaited<ReturnType<typeof readCursorRow>>;
      try {
        cursor = await withTimeout(readCursorRow(db), dbReadyTimeoutMs);
      } catch {
        const body: HealthResponse = {
          status: "unhealthy",
          dbReady: false,
          indexedLedger: null,
          latestLedger: null,
          lagLedgers: null,
          lastBatchAt: null,
          pool: readPool(),
        };
        return reply.code(503).send(body);
      }

      const indexedLedger = cursor ? Number(cursor.lastLedger) : null;
      let tip: number | null = null;
      try {
        tip = await latestLedger();
      } catch {
        // Reported as status "unknown" below.
      }
      const lagLedgers =
        tip !== null && indexedLedger !== null ? Math.max(0, tip - indexedLedger) : null;
      const status: HealthResponse["status"] =
        lagLedgers === null ? "unknown" : lagLedgers > maxLagLedgers ? "lagging" : "ok";
      const body: HealthResponse = {
        status,
        dbReady: true,
        indexedLedger,
        latestLedger: tip,
        lagLedgers,
        lastBatchAt: cursor?.updatedAt.toISOString() ?? null,
        pool: readPool(),
      };
      return reply.code(status === "ok" ? 200 : 503).send(body);
    });
  };
}
