import type * as DuckDbModule from "duckdb";

const databases = new Map<string, Promise<DuckDbModule.Database>>();

/**
 * Limits for the big write that publishes a site's readings (writeEnergyFactProjectMaterialization): how much memory
 * DuckDB may use before it moves that work to its temporary folder on disk (`<file>.tmp` beside the database), and how
 * many worker threads it runs. Reads keep DuckDB's own settings.
 *
 * The nightly Tuya update rebuilds a site's whole history in that write. With DuckDB's defaults (80% of the memory it
 * can see, one thread per core) it grew past the API container's 1,400 MB and the kernel killed the API at 02:00
 * almost every night, instead of DuckDB spilling to disk.
 *
 * Measured on made-up readings the size of the busiest site (20 meters, 75 days) with the server's malloc settings, in
 * a 1,400 MB container: with DuckDB's defaults the rebuild added about 690 MB (1,310 MB on twice the history), and
 * starting from the 890 MB the API holds during the day it was killed, as on the server. With 384 MB and one thread it
 * added about 445 MB (500 MB on twice the history) and finished from that start at about 1,340 MB (1,390 MB). 256 MB
 * refused the larger history with DuckDB's Out of Memory error, because part of the rebuild cannot spill.
 *
 * Only the write is limited: a database-wide 384 MB also refused large reads (the Preschool demo's analysis) that do
 * not spill. The limits are DuckDB settings for the whole database, so they are set just before the write and put back
 * right after it; a read of the same client's database during those seconds shares them.
 */
export const DEFAULT_DUCKDB_WRITE_MEMORY_LIMIT = "384MB";
export const DEFAULT_DUCKDB_WRITE_THREADS = "1";
const MEMORY_SIZE = /^\d+(\.\d+)?\s*(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i;
const THREAD_COUNT = /^[1-9]\d{0,2}$/;

export type DuckDbWriteLimits = { memoryLimit: string | null; threads: string | null };

/**
 * ENERGYIQ_DUCKDB_WRITE_MEMORY_LIMIT changes the write's memory limit ("512MB", "1GB") and ENERGYIQ_DUCKDB_WRITE_THREADS
 * its threads ("2"); "off" leaves DuckDB's own setting. A value DuckDB would not read falls back to the default rather
 * than fail the write.
 */
export const duckDbWriteLimits = (env: Record<string, string | undefined> = process.env): DuckDbWriteLimits => {
  const setting = (name: string, valid: RegExp, fallback: string): string | null => {
    const configured = env[name]?.trim();
    if (configured && /^off$/i.test(configured)) return null;
    return configured && valid.test(configured) ? configured : fallback;
  };
  return {
    memoryLimit: setting("ENERGYIQ_DUCKDB_WRITE_MEMORY_LIMIT", MEMORY_SIZE, DEFAULT_DUCKDB_WRITE_MEMORY_LIMIT),
    threads: setting("ENERGYIQ_DUCKDB_WRITE_THREADS", THREAD_COUNT, DEFAULT_DUCKDB_WRITE_THREADS),
  };
};

const run = (connection: DuckDbModule.Connection, sql: string): Promise<void> => new Promise((resolve, reject) => {
  connection.run(sql, (error) => error ? reject(error) : resolve());
});
const currentSetting = (connection: DuckDbModule.Connection, name: "memory_limit"): Promise<string> => new Promise((resolve, reject) => {
  connection.all(`SELECT current_setting('${name}')::VARCHAR AS value`, (error, rows) => error ? reject(error) : resolve(String(rows[0]?.value)));
});

/**
 * Each database's own memory limit, as DuckDB reported it before the first write changed it. `RESET memory_limit`
 * puts the reported setting back but leaves DuckDB's real limit (its buffer manager) at the write limit, so reads that
 * follow would stay capped; the limit is therefore set back explicitly. Reading it again before every write would
 * lose a little to rounding each time ("6.2 GiB" comes back as 6.1), so the first reading is kept for the database's
 * life (this module keeps one handle per file for the process's life).
 */
const ownMemoryLimits = new Map<string, string>();

/** Sets the write limits on the database at `path`, through `connection`. Both values are checked by duckDbWriteLimits. */
export const applyDuckDbWriteLimits = async (path: string, connection: DuckDbModule.Connection, limits: DuckDbWriteLimits): Promise<void> => {
  if (limits.memoryLimit) {
    if (!ownMemoryLimits.has(path)) ownMemoryLimits.set(path, await currentSetting(connection, "memory_limit"));
    await run(connection, `SET memory_limit = '${limits.memoryLimit}'`);
  }
  if (limits.threads) await run(connection, `SET threads = ${limits.threads}`);
};

/** Puts back the database's own settings for whatever applyDuckDbWriteLimits changed. */
export const resetDuckDbWriteLimits = async (path: string, connection: DuckDbModule.Connection, limits: DuckDbWriteLimits): Promise<void> => {
  const own = ownMemoryLimits.get(path);
  if (limits.memoryLimit && own && MEMORY_SIZE.test(own)) await run(connection, `SET memory_limit = '${own}'`);
  // RESET does bring the worker threads back.
  if (limits.threads) await run(connection, "RESET threads");
};

/**
 * duckdb@1.4.x on Node 24 cannot reliably reopen the same file after
 * Database.close() in one process. Keep one Database handle per path and use
 * short-lived connections for individual operations.
 */
export const getDuckDbDatabase = async (path: string): Promise<DuckDbModule.Database> => {
  const existing = databases.get(path);
  if (existing) {
    return await existing;
  }
  const opening = openDuckDbDatabase(path);
  databases.set(path, opening);
  try {
    return await opening;
  } catch (error) {
    databases.delete(path);
    throw error;
  }
};

export const openDuckDbDatabase = async (path: string): Promise<DuckDbModule.Database> => {
  const duckdb = await loadDuckDb();
  return await new Promise<DuckDbModule.Database>((resolve, reject) => {
    const database = new duckdb.Database(path, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve(database);
      }
    });
  });
};

const loadDuckDb = async (): Promise<typeof DuckDbModule> => {
  const loaded = await import("duckdb") as unknown as { default?: typeof DuckDbModule } & typeof DuckDbModule;
  return loaded.default ?? loaded;
};
