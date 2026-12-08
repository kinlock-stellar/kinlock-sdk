import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client.js";

describe("createDb TLS configuration", () => {
  it("enforces strict TLS for remote Postgres URLs", async () => {
    const spy = vi.spyOn(pg, "Pool");
    const { close } = createDb("postgres://user:pass@db.example.com:5432/kinlock");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        ssl: { rejectUnauthorized: true },
      }),
    );
    await close();
    spy.mockRestore();
  });

  it("skips TLS for localhost URLs", async () => {
    const spy = vi.spyOn(pg, "Pool");
    const { close } = createDb("postgres://postgres:ci@localhost:5432/postgres");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        ssl: undefined,
      }),
    );
    await close();
    spy.mockRestore();
  });

  it("honors explicit sslmode=disable for isolated Docker CI containers", async () => {
    const spy = vi.spyOn(pg, "Pool");
    const { close } = createDb("postgres://postgres:ci@pg:5432/postgres?sslmode=disable");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        ssl: undefined,
      }),
    );
    await close();
    spy.mockRestore();
  });
});
