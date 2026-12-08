import { describe, expect, it } from "vitest";
import { buildServer, createRateLimiter } from "../src/api/server.js";
import type { Db } from "../src/db/client.js";

/**
 * Minimal DB stub for rate-limit tests: the onRequest rate-limit hook executes before
 * route handlers touch Postgres, and invalid query params return 400 after passing
 * the rate-limit hook without querying the database.
 */
const stubDb = {} as unknown as Db;

function makeServer(opts: { trustProxy?: boolean | number; max?: number; windowMs?: number }) {
  return buildServer(
    { db: stubDb, latestLedger: async () => 100, maxLagLedgers: 10 },
    {
      logger: false,
      trustProxy: opts.trustProxy,
      rateLimiter: createRateLimiter({
        max: opts.max ?? 2,
        windowMs: opts.windowMs ?? 60_000,
      }),
    },
  );
}

describe("indexer rate limiter and proxy trust isolation (#9)", () => {
  it("ignores spoofed X-Forwarded-For headers when trustProxy is false", async () => {
    const app = makeServer({ trustProxy: false, max: 2 });
    const req = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/locks?limit=0", // 400 after passing rate limiter
        remoteAddress: "198.51.100.42",
        headers: { "x-forwarded-for": xff },
      });

    // Rotating X-Forwarded-For values from the same socket must share a single bucket.
    expect((await req("203.0.113.1")).statusCode).toBe(400);
    expect((await req("203.0.113.2")).statusCode).toBe(400);

    const blocked = await req("203.0.113.3");
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "rate_limited" });
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it("keys on the proxy-appended IP and rejects client-spoofed XFF prefixes under trustProxy: 1", async () => {
    const app = makeServer({ trustProxy: 1, max: 1 });
    const req = (xff: string, path = "/payees?country=invalid") =>
      app.inject({
        method: "GET",
        url: path,
        remoteAddress: "10.0.0.5", // reverse proxy socket address
        headers: { "x-forwarded-for": xff },
      });

    // Client A exhausts its bucket (1 request allowed).
    expect((await req("203.0.113.10")).statusCode).toBe(400);
    expect((await req("203.0.113.10")).statusCode).toBe(429);

    // Client A tries to bypass the limit by prepending rotating spoofed IPs in X-Forwarded-For.
    // With trustProxy: 1, only the rightmost proxy-appended IP (203.0.113.10) is trusted.
    for (const spoofed of [
      "192.0.2.1, 203.0.113.10",
      "192.0.2.2, 198.51.100.7, 203.0.113.10",
      "127.0.0.1, 203.0.113.10",
    ]) {
      const res = await req(spoofed, "/locks?limit=0");
      expect(res.statusCode, `spoofed header ${spoofed} must stay limited`).toBe(429);
      expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    }

    // Distinct Client B behind the same reverse proxy keeps its own bucket.
    expect((await req("203.0.113.11")).statusCode).toBe(400);
    expect((await req("192.0.2.99, 203.0.113.11")).statusCode).toBe(429);
  });

  it("enforces bounded hop count when trustProxy is 2", async () => {
    const app = makeServer({ trustProxy: 2, max: 1 });
    const req = (xff: string) =>
      app.inject({
        method: "GET",
        url: "/locks?limit=0",
        remoteAddress: "10.0.0.2",
        headers: { "x-forwarded-for": xff },
      });

    // Two trusted hops (edge proxy 10.0.0.1 -> app proxy 10.0.0.2): client is 203.0.113.20.
    expect((await req("203.0.113.20, 10.0.0.1")).statusCode).toBe(400);
    // Spoofed prefix before the two trusted hops cannot bypass 203.0.113.20's bucket.
    expect((await req("192.0.2.55, 203.0.113.20, 10.0.0.1")).statusCode).toBe(429);
    // Different client behind the same two-hop proxy chain gets its own bucket.
    expect((await req("192.0.2.55, 203.0.113.21, 10.0.0.1")).statusCode).toBe(400);
  });

  it("never rate limits /health or /health?query even when client bucket is exhausted", async () => {
    const app = buildServer(
      {
        db: {
          execute: async () => ({ rows: [] }),
        } as unknown as Db,
        latestLedger: async () => {
          throw new Error("rpc unavailable");
        },
        maxLagLedgers: 10,
      },
      {
        logger: false,
        trustProxy: 1,
        rateLimiter: createRateLimiter({ max: 1, windowMs: 60_000 }),
      },
    );

    const headers = { "x-forwarded-for": "203.0.113.50" };
    expect((await app.inject({ method: "GET", url: "/locks?limit=0", headers })).statusCode).toBe(
      400,
    );
    expect((await app.inject({ method: "GET", url: "/locks?limit=0", headers })).statusCode).toBe(
      429,
    );

    // /health and /health?check=1 bypass the onRequest limiter completely (never 429).
    expect((await app.inject({ method: "GET", url: "/health", headers })).statusCode).not.toBe(429);
    expect(
      (await app.inject({ method: "GET", url: "/health?check=1", headers })).statusCode,
    ).not.toBe(429);
  });

  it("computes Retry-After deterministically, resets after window expiry, and bounds memory", () => {
    const limiter = createRateLimiter({ max: 2, windowMs: 10_000, maxClients: 2 });
    const t0 = 1_700_000_000_000;

    expect(limiter.hit("203.0.113.1", t0)).toBeNull();
    expect(limiter.hit("203.0.113.1", t0 + 1000)).toBeNull();
    // 3rd hit at t0 + 2500ms -> 7.5s remaining -> Retry-After = 8s
    expect(limiter.hit("203.0.113.1", t0 + 2500)).toBe(8);
    // Window expires at t0 + 10_000ms -> allowed again
    expect(limiter.hit("203.0.113.1", t0 + 10_000)).toBeNull();

    // Bounded client map evicts expired/overflow entries cleanly without throwing
    expect(limiter.hit("203.0.113.2", t0 + 10_100)).toBeNull();
    expect(limiter.hit("203.0.113.3", t0 + 10_200)).toBeNull();
  });
});
