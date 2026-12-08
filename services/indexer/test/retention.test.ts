import { beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { chainEvents, indexerCursor } from "../src/db/schema.js";
import { ingestBatch } from "../src/ingest/poller.js";
import { pruneExpiredChainEvents } from "../src/ingest/retention.js";
import {
  CONTRACT_ID,
  fakeRpc,
  fixture,
  fixtureLocks,
  freshDb,
  START_LEDGER,
  snapshot,
} from "./helpers/fixtures.js";

const validEnv = {
  DATABASE_URL: "postgres://kinlock:kinlock@localhost:5432/kinlock",
  STELLAR_RPC_URLS: "https://rpc-a.example, https://rpc-b.example",
  STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  KINLOCK_CONTRACT_ID: "CCSHDQFRYFC3AHV5NE6ULQW6X2CMG5RPANBORDXJGSUD6UKECASJQBRI",
  KINLOCK_START_LEDGER: "5052300",
};

describe("EVENT_RETENTION_DAYS config", () => {
  it("defaults to 90 days and 1h prune interval", () => {
    const config = loadConfig(validEnv);
    expect(config.EVENT_RETENTION_DAYS).toBe(90);
    expect(config.EVENT_PRUNE_INTERVAL_MS).toBe(3_600_000);
  });

  it("allows 0 to disable pruning and rejects negative or non-integer values", () => {
    expect(loadConfig({ ...validEnv, EVENT_RETENTION_DAYS: "0" }).EVENT_RETENTION_DAYS).toBe(0);
    expect(() => loadConfig({ ...validEnv, EVENT_RETENTION_DAYS: "-1" })).toThrow();
    expect(() => loadConfig({ ...validEnv, EVENT_RETENTION_DAYS: "7.5" })).toThrow();
  });
});

describe("pruneExpiredChainEvents", () => {
  beforeAll(async () => {
    await freshDb();
  }, 30_000);

  it("deletes rows strictly older than the cutoff and keeps boundary/newer rows", async () => {
    const { db } = await freshDb();
    const now = new Date("2026-12-08T12:00:00.000Z");
    const cutoff = new Date(now.getTime() - 30 * 86_400_000);

    await db.insert(chainEvents).values([
      {
        eventType: "LockCreated",
        schemaVersion: 1,
        ledger: 100n,
        ledgerTime: new Date(cutoff.getTime() - 1_000),
        txHash: "tx-older",
        eventIndex: 0,
        payload: { key: "1" },
      },
      {
        eventType: "LockCreated",
        schemaVersion: 1,
        ledger: 101n,
        ledgerTime: cutoff,
        txHash: "tx-boundary",
        eventIndex: 0,
        payload: { key: "2" },
      },
      {
        eventType: "LockCreated",
        schemaVersion: 1,
        ledger: 102n,
        ledgerTime: new Date(cutoff.getTime() + 1_000),
        txHash: "tx-newer",
        eventIndex: 0,
        payload: { key: "3" },
      },
    ]);

    const result = await pruneExpiredChainEvents(db, { retentionDays: 30, now });
    expect(result.deleted).toBe(1);
    expect(result.batches).toBe(1);
    expect(result.cutoff?.toISOString()).toBe(cutoff.toISOString());

    const remaining = await db.select({ txHash: chainEvents.txHash }).from(chainEvents);
    expect(remaining.map((r) => r.txHash).sort()).toEqual(["tx-boundary", "tx-newer"]);
  });

  it("deletes expired rows across multiple bounded batches and is idempotent", async () => {
    const { db } = await freshDb();
    const now = new Date("2026-12-08T12:00:00.000Z");
    const oldTime = new Date("2026-01-01T00:00:00.000Z");

    await db.insert(chainEvents).values(
      Array.from({ length: 5 }, (_, idx) => ({
        eventType: "Released",
        schemaVersion: 1,
        ledger: BigInt(200 + idx),
        ledgerTime: new Date(oldTime.getTime() + idx * 1_000),
        txHash: `tx-old-${idx}`,
        eventIndex: 0,
        payload: { key: String(idx) },
      })),
    );

    const first = await pruneExpiredChainEvents(db, { retentionDays: 30, now, batchSize: 2 });
    expect(first.deleted).toBe(5);
    expect(first.batches).toBe(3);

    const second = await pruneExpiredChainEvents(db, { retentionDays: 30, now, batchSize: 2 });
    expect(second.deleted).toBe(0);
    expect(second.batches).toBe(0);
  });

  it("does nothing when retentionDays is 0", async () => {
    const { db } = await freshDb();
    await db.insert(chainEvents).values({
      eventType: "LockCreated",
      schemaVersion: 1,
      ledger: 100n,
      ledgerTime: new Date("2020-01-01T00:00:00.000Z"),
      txHash: "tx-ancient",
      eventIndex: 0,
      payload: { key: "1" },
    });

    const result = await pruneExpiredChainEvents(db, { retentionDays: 0 });
    expect(result).toEqual({ deleted: 0, batches: 0, cutoff: null });

    const remaining = await db.select().from(chainEvents);
    expect(remaining).toHaveLength(1);
  });

  it("never affects locks, tranches, payees, or indexer_cursor", async () => {
    const { db } = await freshDb();
    const rpc = fakeRpc(fixture.events);
    await ingestBatch({
      db,
      rpc,
      locks: fixtureLocks(),
      contractId: CONTRACT_ID,
      startLedger: START_LEDGER,
    });

    const before = await snapshot(db);
    const cursorBefore = await db.select().from(indexerCursor);
    expect(before.chainEvents.length).toBeGreaterThan(0);
    expect(before.locks.length).toBeGreaterThan(0);
    expect(cursorBefore).toHaveLength(1);

    const farFuture = new Date("2030-01-01T00:00:00.000Z");
    const result = await pruneExpiredChainEvents(db, { retentionDays: 30, now: farFuture });
    expect(result.deleted).toBe(before.chainEvents.length);

    const after = await snapshot(db);
    const cursorAfter = await db.select().from(indexerCursor);
    expect(after.chainEvents).toHaveLength(0);
    expect(after.locks).toEqual(before.locks);
    expect(after.tranches).toEqual(before.tranches);
    expect(after.payees).toEqual(before.payees);
    expect(cursorAfter).toEqual(cursorBefore);
  });
});
