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

function serverWith(opts: { trustProxy?: boolean | number; max?: number; windowMs?: number }) {
  return buildServer(
    { db, latestLedger: async () => indexedLedger + 1, maxLagLedgers: 10 },
    {
      logger: false,
      trustProxy: opts.trustProxy,
      rateLimiter: createRateLimiter({
        max: opts.max ?? 1,
        windowMs: opts.windowMs ?? 60_000,
      }),
    },
  );
}

describe("indexer rate limiter and proxy trust hardening (#9)", () => {
  it("ignores spoofed X-Forwarded-For headers when trustProxy is false", async () => {
    const app = serverWith({ trustProxy: false, max: 2 });
    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/locks?limit=1",
        remoteAddress: "198.51.100.42",
        headers: { "x-forwarded-for": xff },
      });

    expect((await hit("203.0.113.1")).statusCode).toBe(200);
    expect((await hit("203.0.113.2")).statusCode).toBe(200);

    // Rotating X-Forwarded-For must NOT bypass the limit when proxy trust is disabled.
    const blocked = await hit("203.0.113.3");
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "rate_limited" });
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    // A genuinely different socket remoteAddress keeps its own bucket.
    const otherSocket = await app.inject({
      method: "GET",
      url: "/locks?limit=1",
      remoteAddress: "198.51.100.99",
      headers: { "x-forwarded-for": "203.0.113.3" },
    });
    expect(otherSocket.statusCode).toBe(200);
  });

  it("keys on the single proxy-appended hop by default (trustProxy: 1) and ignores spoofed prefixes", async () => {
    const app = serverWith({ max: 1 });
    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/payees?limit=1",
        remoteAddress: "10.0.0.10",
        headers: { "x-forwarded-for": xff },
      });

    expect((await hit("203.0.113.10")).statusCode).toBe(200);
    // Rotating spoofed prefix while rightmost proxy-appended IP is unchanged must 429.
    for (const spoofed of [
      "198.51.100.1, 203.0.113.10",
      "192.0.2.5, 198.51.100.2, 203.0.113.10",
      "127.0.0.1, 203.0.113.10",
    ]) {
      const res = await hit(spoofed);
      expect(res.statusCode, spoofed).toBe(429);
      expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    }

    // Distinct real client behind the same proxy gets its own bucket.
    expect((await hit("198.51.100.1, 203.0.113.11")).statusCode).toBe(200);
  });

  it("respects multi-hop trustProxy (trustProxy: 2) while rejecting deeper spoofed prefixes", async () => {
    const app = serverWith({ trustProxy: 2, max: 1 });
    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/locks?limit=1",
        remoteAddress: "10.0.0.20",
        headers: { "x-forwarded-for": xff },
      });

    // Chain: [spoofed_client_prefix, real_client, edge_proxy] -> 2 hops from socket selects real_client.
    expect((await hit("192.0.2.1, 203.0.113.50, 10.1.0.1")).statusCode).toBe(200);
    // Changing the spoofed prefix before real_client must still hit 203.0.113.50's bucket.
    const blocked = await hit("192.0.2.99, 203.0.113.50, 10.1.0.2");
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    // Different real_client at hop 2 is allowed.
    expect((await hit("192.0.2.99, 203.0.113.51, 10.1.0.2")).statusCode).toBe(200);
  });

  it("trusts the full XFF chain when trustProxy is true", async () => {
    const app = serverWith({ trustProxy: true, max: 1 });
    const hit = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/payees?limit=1",
        remoteAddress: "10.0.0.30",
        headers: { "x-forwarded-for": xff },
      });

    expect((await hit("203.0.113.70, 10.1.0.1")).statusCode).toBe(200);
    expect((await hit("203.0.113.70, 10.1.0.2")).statusCode).toBe(429);
    expect((await hit("203.0.113.71, 10.1.0.2")).statusCode).toBe(200);
  });

  it("exempts /health and /health?query even after client budget is exhausted", async () => {
    const app = serverWith({ trustProxy: 1, max: 1 });
    const headers = { "x-forwarded-for": "203.0.113.88" };

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/locks?limit=1",
          remoteAddress: "10.0.0.5",
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/locks?limit=1",
          remoteAddress: "10.0.0.5",
          headers,
        })
      ).statusCode,
    ).toBe(429);

    expect(
      (await app.inject({ method: "GET", url: "/health", remoteAddress: "10.0.0.5", headers }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/health?probe=1",
          remoteAddress: "10.0.0.5",
          headers,
        })
      ).statusCode,
    ).toBe(200);
  });

  it("returns accurate Retry-After seconds, resets on window expiry, and bounds memory", () => {
    const limiter = createRateLimiter({ max: 2, windowMs: 10_000, maxClients: 2 });
    const t0 = 1_000_000;

    expect(limiter.hit("203.0.113.1", t0)).toBeNull();
    expect(limiter.hit("203.0.113.1", t0 + 1_000)).toBeNull();
    // 9s left in window -> Retry-After = 9
    expect(limiter.hit("203.0.113.1", t0 + 1_000)).toBe(9);
    // 250ms left in window -> Retry-After rounds up to 1
    expect(limiter.hit("203.0.113.1", t0 + 9_750)).toBe(1);
    // Window elapsed -> bucket resets
    expect(limiter.hit("203.0.113.1", t0 + 10_000)).toBeNull();

    // Evicts expired entries when maxClients is reached, then clears if all entries are active.
    expect(limiter.hit("203.0.113.2", t0 + 10_000)).toBeNull();
    expect(limiter.hit("203.0.113.3", t0 + 10_500)).toBeNull();
    expect(limiter.hit("203.0.113.1", t0 + 25_000)).toBeNull();
  });
});
