import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DatabaseSync } from "node:sqlite";

import { allowSixMonthReadingRetention, createMetadataStore } from "./index.js";

describe("Reading retention store", () => {
  it("keeps everything by default, and stores 3, 6 or 12 months per client", () => {
    const root = mkdtempSync(join(tmpdir(), "metadata-reading-retention-"));
    const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite"), secret_master_key: "reading-retention-master-key" });
    try {
      const migration = metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0059_energyiq_reading_retention'").get();
      expect(migration).toBeDefined();
      const store = metadata.energyIq.readingRetention;
      expect(store.get("client-a")).toBeUndefined();
      expect(store.list()).toEqual([]);

      store.set({ workspace_id: "client-a", months: 3, updated_by: "admin", updated_at: "2026-11-18T00:00:00.000Z" });
      store.set({ workspace_id: "client-b", months: 12, updated_by: "admin", updated_at: "2026-11-18T00:00:00.000Z" });
      store.set({ workspace_id: "client-a", months: 12, updated_by: "admin2", updated_at: "2026-11-18T01:00:00.000Z" });
      expect(store.get("client-a")).toBe(12);
      expect(store.list()).toEqual([
        { workspace_id: "client-a", months: 12, updated_by: "admin2", updated_at: "2026-11-18T01:00:00.000Z" },
        { workspace_id: "client-b", months: 12, updated_by: "admin", updated_at: "2026-11-18T00:00:00.000Z" },
      ]);

      store.set({ workspace_id: "client-a", months: null, updated_by: "admin" });
      expect(store.get("client-a")).toBeUndefined();
      // Migration 0064 also allows 6 months; anything else is still refused, by the store and by the table.
      expect(metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0064_energyiq_reading_retention_six_months'").get()).toBeDefined();
      store.set({ workspace_id: "client-c", months: 6, updated_by: "admin" });
      expect(store.get("client-c")).toBe(6);
      expect(store.get("client-b")).toBe(12);
      expect(() => store.set({ workspace_id: "client-d", months: 9 as never, updated_by: "admin" })).toThrow("ENERGYIQ_READING_RETENTION_INVALID");
      expect(() => metadata.db.prepare("INSERT INTO workspace_reading_retention VALUES ('client-e', 9, 'x', 'y')").run()).toThrow();
    } finally {
      metadata.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("keeps every client's setting when the table is rebuilt to allow 6 months", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE workspace_reading_retention (
      workspace_id TEXT PRIMARY KEY, months INTEGER NOT NULL CHECK (months IN (3, 12)), updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO workspace_reading_retention VALUES ('client-a', 3, 'admin', '2026-11-18T00:00:00.000Z'), ('client-b', 12, 'admin', '2026-11-19T00:00:00.000Z');`);
    expect(() => db.prepare("INSERT INTO workspace_reading_retention VALUES ('client-c', 6, 'x', 'y')").run()).toThrow();
    allowSixMonthReadingRetention(db);
    db.prepare("INSERT INTO workspace_reading_retention VALUES ('client-c', 6, 'x', 'y')").run();
    expect(db.prepare("SELECT workspace_id, months, updated_at FROM workspace_reading_retention ORDER BY workspace_id").all().map(row => ({ ...row }))).toEqual([
      { workspace_id: "client-a", months: 3, updated_at: "2026-11-18T00:00:00.000Z" },
      { workspace_id: "client-b", months: 12, updated_at: "2026-11-19T00:00:00.000Z" },
      { workspace_id: "client-c", months: 6, updated_at: "y" },
    ]);
    db.close();
  });
});
