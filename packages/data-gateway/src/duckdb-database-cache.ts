import type * as DuckDbModule from "duckdb";

const databases = new Map<string, Promise<DuckDbModule.Database>>();

/**
 * How much memory each DuckDB database may use for its own work before it moves that work to its temporary folder on
 * disk (`<file>.tmp` beside the database), and how many worker threads it runs.
 *
 * Without settings DuckDB assumes it may use 80% of the memory it can see and one thread per core. The API runs in a
 * container capped at 1,400 MB, already holds several hundred MB of its own and keeps one database open per client, so
 * the nightly rebuild of a site's whole history (the facts step of a Tuya update) grew past the container's limit and
 * the kernel killed the API every night instead of DuckDB spilling to disk.
 *
 * Measured on made-up readings the size of the busiest site (20 meters, 75 days) with the server's malloc settings, in
 * a 1,400 MB container: with DuckDB's defaults the nightly rebuild added about 690 MB (1,310 MB on twice the history),
 * and starting from the 890 MB the API holds during the day it was killed, as on the server. With 384 MB and one
 * thread it added about 445 MB (500 MB on twice the history) and finished from that start at about 1,340 MB
 * (1,390 MB). A lower limit refused the rebuild with DuckDB's Out of Memory error on the larger history, because part
 * of it cannot spill; more threads each add their own working memory without making it faster on the server's 2 cores.
 */
export const DEFAULT_DUCKDB_MEMORY_LIMIT = "384MB";
export const DEFAULT_DUCKDB_THREADS = "1";
const MEMORY_SIZE = /^\d+(\.\d+)?\s*(B|KB|MB|GB|KiB|MiB|GiB)$/i;
const THREAD_COUNT = /^[1-9]\d{0,2}$/;

/**
 * DuckDB settings for every database this process opens. ENERGYIQ_DUCKDB_MEMORY_LIMIT changes the limit ("512MB",
 * "1GB") and ENERGYIQ_DUCKDB_THREADS the worker threads ("2"); "off" leaves DuckDB's own default for that setting. A
 * value DuckDB would not read falls back to the default rather than stop the API from starting.
 */
export const duckDbDatabaseConfig = (env: Record<string, string | undefined> = process.env): Record<string, string> => {
  const setting = (name: string, valid: RegExp, fallback: string): string | null => {
    const configured = env[name]?.trim();
    if (configured && /^off$/i.test(configured)) return null;
    return configured && valid.test(configured) ? configured : fallback;
  };
  const memoryLimit = setting("ENERGYIQ_DUCKDB_MEMORY_LIMIT", MEMORY_SIZE, DEFAULT_DUCKDB_MEMORY_LIMIT);
  const threads = setting("ENERGYIQ_DUCKDB_THREADS", THREAD_COUNT, DEFAULT_DUCKDB_THREADS);
  return { ...(memoryLimit ? { memory_limit: memoryLimit } : {}), ...(threads ? { threads } : {}) };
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
    const database = new duckdb.Database(path, duckDbDatabaseConfig(), (error) => {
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
