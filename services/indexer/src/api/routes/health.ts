import type { FastifyInstance } from "fastify";
import { readCursorRow } from "../../ingest/cursor.js";
import type { ApiDeps } from "../http.js";
import type { HealthPoolMetrics, HealthResponse } from "../schemas.js";

const DEFAULT_DB_PROBE_TIMEOUT_MS = 2_000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("db_probe_timeout")), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readPoolMetrics(fn?: () => HealthPoolMetrics): HealthPoolMetrics | null {
  if (!fn) return null;
  try {
    const m = fn();
    return {
      totalCount: m.totalCount,
      idleCount: m.idleCount,
      waitingCount: m.waitingCount,
    };
  } catch {
    return null;
  }
}

/**
 * GET /health: database readiness + indexer lag against the chain tip. Roadmap M2-12.
 * 200 when DB is ready and lag is within `maxLagLedgers`; 503 when DB is unavailable/wedged,
 * lagging, or when the chain tip can't be read.
 */
export function healthRoutes({
  db,
  latestLedger,
  maxLagLedgers,
  poolMetrics,
  dbProbeTimeoutMs = DEFAULT_DB_PROBE_TIMEOUT_MS,
}: ApiDeps) {
  return async (app: FastifyInstance): Promise<void> => {
    app.get("/health", async (_req, reply) => {
      let cursor: Awaited<ReturnType<typeof readCursorRow>>;
      try {
        cursor = await withTimeout(readCursorRow(db), dbProbeTimeoutMs);
      } catch {
        const body: HealthResponse = {
          status: "db_unavailable",
          dbReady: false,
          indexedLedger: null,
          latestLedger: null,
          lagLedgers: null,
          lastBatchAt: null,
          pool: readPoolMetrics(poolMetrics),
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
        pool: readPoolMetrics(poolMetrics),
      };
      return reply.code(status === "ok" ? 200 : 503).send(body);
    });
  };
}
