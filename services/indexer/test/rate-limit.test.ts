import { beforeAll, describe, expect, it } from "vitest";
import { buildServer, createRateLimiter } from "../src/api/server.js";
import type { Db } from "../src/db/client.js";
import { ingestBatch } from "../src/ingest/poller.js";
import { syncRegistry } from "../src/registry/sync.js";
import {
  CONTRACT_ID,
  fakeRpc,
  fixture,
  fixtureLocks,
  freshDb,
  REGISTRY_FIXTURES,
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
  await syncRegistry(db, REGISTRY_FIXTURES);
}, 60_000);

function makeDeps() {
  return { db, latestLedger: async () => indexedLedger + 2, maxLagLedgers: 10 };
}

describe("rate limiter X-Forwarded-For and trustProxy hardening", () => {
  it("ignores spoofed X-Forwarded-For headers when trustProxy is disabled (false)", async () => {
    const app = buildServer(makeDeps(), {
      logger: false,
      trustProxy: false,
      rateLimiter: createRateLimiter({ max: 2, windowMs: 60_000 }),
    });

    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/payees?limit=1",
        remoteAddress: "198.51.100.77",
        headers: { "x-forwarded-for": xff },
      });

    expect((await hit("203.0.113.1")).statusCode).toBe(200);
    expect((await hit("203.0.113.2")).statusCode).toBe(200);
    // Rotating spoofed X-Forwarded-For must NOT bypass the per-socket rate limit.
    const blocked = await hit("203.0.113.3");
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "rate_limited" });
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    await app.close();
  });

  it("keys on the single proxy-appended hop when trustProxy=1 and rejects spoofed prefixes", async () => {
    const app = buildServer(makeDeps(), {
      logger: false,
      trustProxy: 1,
      rateLimiter: createRateLimiter({ max: 1, windowMs: 60_000 }),
    });

    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/locks?limit=1",
        remoteAddress: "10.0.0.5",
        headers: { "x-forwarded-for": xff },
      });

    expect((await hit("203.0.113.10")).statusCode).toBe(200);
    // Attacker rotates prepended spoofed IPs while rightmost proxy-appended IP stays 203.0.113.10.
    expect((await hit("198.51.100.1, 203.0.113.10")).statusCode).toBe(429);
    expect((await hit("198.51.100.2, 192.0.2.9, 203.0.113.10")).statusCode).toBe(429);

    // Different real client behind the same proxy keeps an independent bucket.
    expect((await hit("198.51.100.1, 203.0.113.11")).statusCode).toBe(200);
    expect((await hit("198.51.100.99, 203.0.113.11")).statusCode).toBe(429);
    await app.close();
  });

  it("keys on the second-from-right hop when trustProxy=2 and ignores further spoofed prefixes", async () => {
    const app = buildServer(makeDeps(), {
      logger: false,
      trustProxy: 2,
      rateLimiter: createRateLimiter({ max: 1, windowMs: 60_000 }),
    });

    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/payees?limit=1",
        remoteAddress: "10.0.0.2",
        headers: { "x-forwarded-for": xff },
      });

    // Chain: <client>, <cdn-edge> (proxy socket is 10.0.0.2).
    expect((await hit("203.0.113.50, 10.1.0.1")).statusCode).toBe(200);
    // Client prepends spoofed IPs before its real address -> still maps to 203.0.113.50.
    expect((await hit("198.51.100.5, 203.0.113.50, 10.1.0.1")).statusCode).toBe(429);
    expect((await hit("192.0.2.88, 198.51.100.6, 203.0.113.50, 10.1.0.1")).statusCode).toBe(429);

    // Another real client behind the same 2-hop chain succeeds.
    expect((await hit("198.51.100.5, 203.0.113.51, 10.1.0.1")).statusCode).toBe(200);
    await app.close();
  });

  it("exempts /health and /health?query while limiting all list API routes", async () => {
    const app = buildServer(makeDeps(), {
      logger: false,
      trustProxy: false,
      rateLimiter: createRateLimiter({ max: 1, windowMs: 60_000 }),
    });

    expect((await app.inject({ method: "GET", url: "/locks?limit=1" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/payees?limit=1" })).statusCode).toBe(429);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health?check=1" })).statusCode).toBe(200);
    await app.close();
  });

  it("resets after windowMs and enforces maxClients memory bound", () => {
    const limiter = createRateLimiter({ max: 2, windowMs: 10_000, maxClients: 2 });
    expect(limiter.hit("c1", 1_000)).toBeNull();
    expect(limiter.hit("c1", 1_000)).toBeNull();
    expect(limiter.hit("c1", 2_000)).toBe(9);
    // Window expires at 11_000 -> allowed again.
    expect(limiter.hit("c1", 11_000)).toBeNull();
    // Bounded client table handles overflow without throwing.
    expect(limiter.hit("c2", 11_000)).toBeNull();
    expect(limiter.hit("c3", 11_000)).toBeNull();
  });
});
