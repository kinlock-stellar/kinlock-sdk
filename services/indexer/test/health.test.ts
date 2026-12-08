import { beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.js";
import type { Db } from "../src/db/client.js";
import { ingestBatch } from "../src/ingest/poller.js";
import {
  CONTRACT_ID,
  fakeRpc,
  fixture,
  fixtureLocks,
  freshDb,
  START_LEDGER,
} from "./helpers/fixtures.js";

let db: Db;
let indexedLedger: number;

beforeAll(async () => {
  ({ db } = await freshDb());
  const r = await ingestBatch({
    db,
    rpc: fakeRpc(fixture.events),
    locks: fixtureLocks(),
    contractId: CONTRACT_ID,
    startLedger: START_LEDGER,
  });
  indexedLedger = r.lastLedger;
}, 60_000);

describe("GET /health database readiness and pool metrics", () => {
  it("returns 200 with dbReady=true and safe pool metrics when healthy", async () => {
    const app = buildServer(
      {
        db,
        latestLedger: async () => indexedLedger + 2,
        maxLagLedgers: 10,
        poolMetrics: () => ({ totalCount: 4, idleCount: 3, waitingCount: 0 }),
      },
      { logger: false },
    );

    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "ok",
      dbReady: true,
      indexedLedger,
      latestLedger: indexedLedger + 2,
      lagLedgers: 2,
      pool: { totalCount: 4, idleCount: 3, waitingCount: 0 },
    });
    await app.close();
  });

  it("returns structured 503 db_unavailable (not 500) when DB query throws", async () => {
    const brokenDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              throw new Error("ECONNREFUSED postgres://secret:pass@host/db");
            },
          }),
        }),
      }),
    } as unknown as Db;

    const app = buildServer(
      {
        db: brokenDb,
        latestLedger: async () => indexedLedger + 2,
        maxLagLedgers: 10,
        poolMetrics: () => ({ totalCount: 10, idleCount: 0, waitingCount: 5 }),
      },
      { logger: false },
    );

    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body).toEqual({
      status: "db_unavailable",
      dbReady: false,
      indexedLedger: null,
      latestLedger: null,
      lagLedgers: null,
      lastBatchAt: null,
      pool: { totalCount: 10, idleCount: 0, waitingCount: 5 },
    });
    // Must never leak raw DB error strings or connection credentials.
    expect(JSON.stringify(body)).not.toContain("secret");
    expect(JSON.stringify(body)).not.toContain("ECONNREFUSED");
    await app.close();
  });

  it("returns structured 503 db_unavailable quickly when DB is wedged past dbProbeTimeoutMs", async () => {
    const wedgedDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => new Promise(() => {}),
          }),
        }),
      }),
    } as unknown as Db;

    const app = buildServer(
      {
        db: wedgedDb,
        latestLedger: async () => indexedLedger + 2,
        maxLagLedgers: 10,
        dbProbeTimeoutMs: 40,
        poolMetrics: () => ({ totalCount: 10, idleCount: 0, waitingCount: 8 }),
      },
      { logger: false },
    );

    const started = Date.now();
    const res = await app.inject({ method: "GET", url: "/health" });
    const elapsed = Date.now() - started;
    expect(res.statusCode).toBe(503);
    expect(elapsed).toBeLessThan(1_000);
    expect(res.json()).toEqual({
      status: "db_unavailable",
      dbReady: false,
      indexedLedger: null,
      latestLedger: null,
      lagLedgers: null,
      lastBatchAt: null,
      pool: { totalCount: 10, idleCount: 0, waitingCount: 8 },
    });
    await app.close();
  });

  it("reports dbReady=true and status=unknown (503) when DB is healthy but RPC fails", async () => {
    const app = buildServer(
      {
        db,
        latestLedger: async () => {
          throw new Error("rpc unavailable");
        },
        maxLagLedgers: 10,
        poolMetrics: () => ({ totalCount: 2, idleCount: 2, waitingCount: 0 }),
      },
      { logger: false },
    );

    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: "unknown",
      dbReady: true,
      indexedLedger,
      latestLedger: null,
      pool: { totalCount: 2, idleCount: 2, waitingCount: 0 },
    });
    await app.close();
  });
});
