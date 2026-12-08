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

describe("GET /health DB readiness gate and pool metrics (#11)", () => {
  it("reports dbReady=true and pool metrics when healthy", async () => {
    const app = buildServer(
      {
        db,
        latestLedger: async () => indexedLedger + 2,
        maxLagLedgers: 10,
        poolMetrics: () => ({ total: 4, idle: 3, waiting: 0 }),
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
      pool: { total: 4, idle: 3, waiting: 0 },
    });
  });

  it("returns pool=null when no pg.Pool metrics provider is wired", async () => {
    const app = buildServer(
      { db, latestLedger: async () => indexedLedger + 1, maxLagLedgers: 10 },
      { logger: false },
    );

    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "ok",
      dbReady: true,
      pool: null,
    });
  });

  it("returns structured 503 unhealthy (not 500) with pool stats when DB throws", async () => {
    const brokenDb = {
      select: () => ({
        from: () => ({
          where: async () => {
            throw new Error("FATAL: password authentication failed for user secret_user");
          },
        }),
      }),
    } as unknown as Db;

    const app = buildServer(
      {
        db: brokenDb,
        latestLedger: async () => indexedLedger + 1,
        maxLagLedgers: 10,
        poolMetrics: () => ({ total: 10, idle: 0, waiting: 5 }),
      },
      { logger: false },
    );

    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body).toEqual({
      status: "unhealthy",
      dbReady: false,
      indexedLedger: null,
      latestLedger: null,
      lagLedgers: null,
      lastBatchAt: null,
      pool: { total: 10, idle: 0, waiting: 5 },
    });
    // Must never leak raw DB error strings, credentials, or PII.
    expect(JSON.stringify(body)).not.toContain("password");
    expect(JSON.stringify(body)).not.toContain("secret_user");
  });

  it("returns structured 503 unhealthy when DB readiness probe hangs past timeout", async () => {
    const hungDb = {
      select: () => ({
        from: () => ({
          where: () => new Promise(() => {}),
        }),
      }),
    } as unknown as Db;

    const app = buildServer(
      {
        db: hungDb,
        latestLedger: async () => indexedLedger + 1,
        maxLagLedgers: 10,
        poolMetrics: () => ({ total: 10, idle: 0, waiting: 12 }),
        dbReadyTimeoutMs: 50,
      },
      { logger: false },
    );

    const t0 = Date.now();
    const res = await app.inject({ method: "GET", url: "/health" });
    const elapsedMs = Date.now() - t0;

    expect(res.statusCode).toBe(503);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(res.json()).toEqual({
      status: "unhealthy",
      dbReady: false,
      indexedLedger: null,
      latestLedger: null,
      lagLedgers: null,
      lastBatchAt: null,
      pool: { total: 10, idle: 0, waiting: 12 },
    });
  });
});
