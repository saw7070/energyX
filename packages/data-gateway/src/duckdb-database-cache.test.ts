import { describe, expect, it } from "vitest";

import {
  applyDuckDbWriteLimits,
  DEFAULT_DUCKDB_WRITE_MEMORY_LIMIT,
  DEFAULT_DUCKDB_WRITE_THREADS,
  duckDbWriteLimits,
  openDuckDbDatabase,
  resetDuckDbWriteLimits,
} from "./duckdb-database-cache.js";

describe("DuckDB write limits", () => {
  it("hold the nightly write to 384 MB and one thread unless the server says otherwise", () => {
    expect([DEFAULT_DUCKDB_WRITE_MEMORY_LIMIT, DEFAULT_DUCKDB_WRITE_THREADS]).toEqual(["384MB", "1"]);
    expect(duckDbWriteLimits({})).toEqual({ memoryLimit: "384MB", threads: "1" });
    expect(duckDbWriteLimits({ ENERGYIQ_DUCKDB_WRITE_MEMORY_LIMIT: " 512MB ", ENERGYIQ_DUCKDB_WRITE_THREADS: "2" })).toEqual({ memoryLimit: "512MB", threads: "2" });
    // "off" leaves DuckDB's own setting (80% of the memory it can see; one thread per core).
    expect(duckDbWriteLimits({ ENERGYIQ_DUCKDB_WRITE_MEMORY_LIMIT: "off", ENERGYIQ_DUCKDB_WRITE_THREADS: "OFF" })).toEqual({ memoryLimit: null, threads: null });
    // A value DuckDB would not read (or that could not be put into SQL safely) falls back to the default.
    expect(duckDbWriteLimits({ ENERGYIQ_DUCKDB_WRITE_MEMORY_LIMIT: "1GB'; DROP TABLE x; --", ENERGYIQ_DUCKDB_WRITE_THREADS: "0" })).toEqual({ memoryLimit: "384MB", threads: "1" });
    expect(duckDbWriteLimits({ ENERGYIQ_DUCKDB_WRITE_MEMORY_LIMIT: "", ENERGYIQ_DUCKDB_WRITE_THREADS: "two" })).toEqual({ memoryLimit: "384MB", threads: "1" });
  });

  it("apply to the write only, and the database's real limit comes back after it, every time", async () => {
    const database = await openDuckDbDatabase(":memory:");
    const connection = database.connect();
    const path = `test-${Math.random()}`;
    // The real limit is DuckDB's buffer manager (pragma_database_size); current_setting only reports the setting.
    const current = () => new Promise<{ setting: string; real: string; threads: string }>((resolve, reject) => {
      connection.all(`SELECT current_setting('memory_limit') AS setting, (SELECT memory_limit FROM pragma_database_size()) AS real,
        current_setting('threads')::VARCHAR AS threads`, (error, rows) =>
        error ? reject(error) : resolve({ setting: String(rows[0]?.setting), real: String(rows[0]?.real), threads: String(rows[0]?.threads) }));
    });
    try {
      const before = await current();
      // Reads keep DuckDB's own settings.
      expect(before.real).not.toBe("366.2 MiB");
      const limits = duckDbWriteLimits({});
      const afterEachWrite: string[] = [];
      for (let night = 0; night < 3; night += 1) {
        await applyDuckDbWriteLimits(path, connection, limits);
        // DuckDB reports 384 MB in its own units: 366.2 MiB.
        expect(await current()).toEqual({ setting: "366.2 MiB", real: "366.2 MiB", threads: "1" });
        await resetDuckDbWriteLimits(path, connection, limits);
        const after = await current();
        expect(after.threads).toBe(before.threads);
        expect(after.real).toBe(after.setting);
        afterEachWrite.push(after.real);
      }
      // Never left at the write limit, and no smaller after the third write than after the first.
      expect(afterEachWrite.every((value) => value !== "366.2 MiB")).toBe(true);
      expect(new Set(afterEachWrite).size).toBe(1);
    } finally {
      await new Promise<void>((resolve) => connection.close(() => resolve()));
      await new Promise<void>((resolve) => database.close(() => resolve()));
    }
  });
});
