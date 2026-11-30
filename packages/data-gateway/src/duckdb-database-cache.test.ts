import { describe, expect, it } from "vitest";

import { DEFAULT_DUCKDB_MEMORY_LIMIT, DEFAULT_DUCKDB_THREADS, duckDbDatabaseConfig, openDuckDbDatabase } from "./duckdb-database-cache.js";

const settings = async (): Promise<{ memory: string; threads: string }> => {
  const database = await openDuckDbDatabase(":memory:");
  try {
    return await new Promise((resolve, reject) => {
      database.all("SELECT current_setting('memory_limit') AS memory, current_setting('threads')::VARCHAR AS threads", (error, rows) =>
        error ? reject(error) : resolve({ memory: String(rows[0]?.memory), threads: String(rows[0]?.threads) }));
    });
  } finally {
    await new Promise<void>((resolve) => database.close(() => resolve()));
  }
};

describe("DuckDB memory limit and threads", () => {
  it("caps every database at 384 MB and one thread unless the server says otherwise", () => {
    expect([DEFAULT_DUCKDB_MEMORY_LIMIT, DEFAULT_DUCKDB_THREADS]).toEqual(["384MB", "1"]);
    expect(duckDbDatabaseConfig({})).toEqual({ memory_limit: "384MB", threads: "1" });
    expect(duckDbDatabaseConfig({ ENERGYIQ_DUCKDB_MEMORY_LIMIT: " 512MB ", ENERGYIQ_DUCKDB_THREADS: "2" })).toEqual({ memory_limit: "512MB", threads: "2" });
    expect(duckDbDatabaseConfig({ ENERGYIQ_DUCKDB_MEMORY_LIMIT: "1GB" })).toEqual({ memory_limit: "1GB", threads: "1" });
    // "off" leaves DuckDB's own default for that setting (80% of the memory it can see; one thread per core).
    expect(duckDbDatabaseConfig({ ENERGYIQ_DUCKDB_MEMORY_LIMIT: "off", ENERGYIQ_DUCKDB_THREADS: "OFF" })).toEqual({});
    // A value DuckDB would not read never stops the API from starting.
    expect(duckDbDatabaseConfig({ ENERGYIQ_DUCKDB_MEMORY_LIMIT: "lots", ENERGYIQ_DUCKDB_THREADS: "0" })).toEqual({ memory_limit: "384MB", threads: "1" });
    expect(duckDbDatabaseConfig({ ENERGYIQ_DUCKDB_MEMORY_LIMIT: "", ENERGYIQ_DUCKDB_THREADS: "two" })).toEqual({ memory_limit: "384MB", threads: "1" });
  });

  it("opens databases with those settings", async () => {
    const previous = { memory: process.env.ENERGYIQ_DUCKDB_MEMORY_LIMIT, threads: process.env.ENERGYIQ_DUCKDB_THREADS };
    delete process.env.ENERGYIQ_DUCKDB_MEMORY_LIMIT;
    delete process.env.ENERGYIQ_DUCKDB_THREADS;
    try {
      // DuckDB reports 384 MB in its own units: 366.2 MiB.
      expect(await settings()).toEqual({ memory: "366.2 MiB", threads: "1" });
    } finally {
      for (const [name, value] of [["ENERGYIQ_DUCKDB_MEMORY_LIMIT", previous.memory], ["ENERGYIQ_DUCKDB_THREADS", previous.threads]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
