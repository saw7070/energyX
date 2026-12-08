import type { DatabaseSync } from "node:sqlite";

/**
 * Telegram alerts for a site. The two group chats its alerts go to are kept with the site's targets
 * (energyiq_project_targets, beside the alert email recipients):
 * - the alerts chat gets every alert the site raises (budget, overnight use, peak demand, meter alerts, unusual use);
 * - the operations chat gets meters and gateways that stop sending or go offline, so someone can go on site. Empty
 *   means the alerts chat gets those too.
 * Messages wait in an outbox written in the same transaction as the alert they are about, keyed per alert, so each one
 * is sent once: a check that runs again adds nothing, and one that fails is tried again at the next check. The bot's
 * token is a server setting (TELEGRAM_BOT_TOKEN), never stored here.
 *
 * The live offline watch (meters Tuya reports offline) remembers which meters it already reported, so it can say once
 * that they went offline and once that they are back.
 */

export type EnergyIqTelegramChatRole = "alerts" | "operations";

export type EnergyIqTelegramChats = {
  projectId: string;
  alertsChatId?: string;
  /** Empty means the alerts chat gets the operations messages too. */
  operationsChatId?: string;
};

export type EnergyIqTelegramMessageRecord = {
  projectId: string;
  key: string;
  role: EnergyIqTelegramChatRole;
  text: string;
  createdAt: string;
  attempts: number;
  lastError?: string;
  sentAt?: string;
};

export type EnergyIqTelegramLiveOfflineRecord = {
  projectId: string;
  meterPointId: string;
  meterName: string;
  offlineSince: string;
  notifiedAt: string;
};

/** A numeric chat ID (groups start with a minus sign, such as -1001234567890), or @name for a public channel or group. */
const CHAT_ID_PATTERN = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/u;
/** Sent or given up, outbox rows are kept this long for the record, then cleared. */
const KEEP_OUTBOX_MS = 30 * 24 * 3_600_000;

/** A chat ID as typed; empty or null clears it. Throws ENERGYIQ_TELEGRAM_CHAT_ID_INVALID. */
export const normalizeTelegramChatId = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string") throw new Error("ENERGYIQ_TELEGRAM_CHAT_ID_INVALID");
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!CHAT_ID_PATTERN.test(trimmed)) throw new Error("ENERGYIQ_TELEGRAM_CHAT_ID_INVALID");
  return trimmed;
};

/**
 * Migration 0063: each site's two Telegram chats (on its targets row), the Telegram outbox, and the meters the live
 * offline watch has reported. Safe to run again.
 */
export const migrateEnergyIqTelegramAlerts = (db: DatabaseSync): void => {
  const columns = (db.prepare("PRAGMA table_info(energyiq_project_targets)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!columns.includes("telegram_alerts_chat_id")) db.exec("ALTER TABLE energyiq_project_targets ADD COLUMN telegram_alerts_chat_id TEXT");
  if (!columns.includes("telegram_operations_chat_id")) db.exec("ALTER TABLE energyiq_project_targets ADD COLUMN telegram_operations_chat_id TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS energyiq_telegram_outbox (
      project_id TEXT NOT NULL,
      message_key TEXT NOT NULL,
      chat_role TEXT NOT NULL CHECK (chat_role IN ('alerts', 'operations')),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_attempt_at TEXT,
      sent_at TEXT,
      PRIMARY KEY (project_id, message_key)
    );
    CREATE INDEX IF NOT EXISTS idx_energyiq_telegram_outbox_pending
      ON energyiq_telegram_outbox(project_id, sent_at, created_at);
    CREATE TABLE IF NOT EXISTS energyiq_telegram_live_offline (
      project_id TEXT NOT NULL,
      meter_point_id TEXT NOT NULL,
      meter_name TEXT NOT NULL,
      offline_since TEXT NOT NULL,
      notified_at TEXT NOT NULL,
      PRIMARY KEY (project_id, meter_point_id)
    );
  `);
};

export class EnergyIqTelegramStore {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Runs `work` as one transaction, so what a check found and the messages about it are saved together. Inside a
   * transaction the caller already opened, the work simply joins it.
   */
  transaction<T>(work: () => T): T {
    const open = (this.db as { isTransaction?: unknown }).isTransaction;
    if (open === true) return work();
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (open === undefined && error instanceof Error && /within a transaction/iu.test(error.message)) return work();
      throw error;
    }
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* SQLite already rolled back */ }
      throw error;
    }
  }

  getChats(projectId: string): EnergyIqTelegramChats {
    const row = this.db.prepare("SELECT telegram_alerts_chat_id, telegram_operations_chat_id FROM energyiq_project_targets WHERE project_id = ?")
      .get(projectId) as { telegram_alerts_chat_id: string | null; telegram_operations_chat_id: string | null } | undefined;
    return {
      projectId,
      ...(row?.telegram_alerts_chat_id ? { alertsChatId: row.telegram_alerts_chat_id } : {}),
      ...(row?.telegram_operations_chat_id ? { operationsChatId: row.telegram_operations_chat_id } : {}),
    };
  }

  /** Changes only the chats given; empty or null clears one. Throws ENERGYIQ_TELEGRAM_CHAT_ID_INVALID. */
  setChats(projectId: string, patch: { alertsChatId?: unknown; operationsChatId?: unknown }, userId: string, now = new Date()): EnergyIqTelegramChats {
    const current = this.getChats(projectId);
    const alerts = patch.alertsChatId === undefined ? current.alertsChatId ?? null : normalizeTelegramChatId(patch.alertsChatId);
    const operations = patch.operationsChatId === undefined ? current.operationsChatId ?? null : normalizeTelegramChatId(patch.operationsChatId);
    this.db.prepare(`
      INSERT INTO energyiq_project_targets (project_id, telegram_alerts_chat_id, telegram_operations_chat_id, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        telegram_alerts_chat_id = excluded.telegram_alerts_chat_id,
        telegram_operations_chat_id = excluded.telegram_operations_chat_id,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run(projectId, alerts, operations, userId, now.toISOString());
    return this.getChats(projectId);
  }

  /** The chat a message for `role` goes to: the operations chat falls back to the alerts chat. */
  chatFor(projectId: string, role: EnergyIqTelegramChatRole): string | undefined {
    const chats = this.getChats(projectId);
    return role === "operations" ? chats.operationsChatId ?? chats.alertsChatId : chats.alertsChatId;
  }

  /** Puts a message in the outbox once; the same key again (a re-check) adds nothing, so it is never sent twice. */
  enqueue(input: { projectId: string; key: string; role: EnergyIqTelegramChatRole; text: string; now: Date }): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO energyiq_telegram_outbox (project_id, message_key, chat_role, body, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(input.projectId, input.key, input.role, input.text, input.now.toISOString());
    return Number(result.changes) > 0;
  }

  /** Messages not sent yet that are still news (written since `sinceIso`) and not given up on, oldest first. */
  pending(projectId: string, sinceIso: string, maxAttempts: number): EnergyIqTelegramMessageRecord[] {
    return (this.db.prepare(`
      SELECT rowid AS position, * FROM energyiq_telegram_outbox
      WHERE project_id = ? AND sent_at IS NULL AND created_at >= ? AND attempts < ?
      ORDER BY created_at, position
    `).all(projectId, sinceIso, maxAttempts) as Array<Record<string, unknown>>).map(mapMessage);
  }

  get(projectId: string, key: string): EnergyIqTelegramMessageRecord | undefined {
    const row = this.db.prepare("SELECT * FROM energyiq_telegram_outbox WHERE project_id = ? AND message_key = ?").get(projectId, key) as Record<string, unknown> | undefined;
    return row ? mapMessage(row) : undefined;
  }

  list(projectId: string): EnergyIqTelegramMessageRecord[] {
    return (this.db.prepare("SELECT rowid AS position, * FROM energyiq_telegram_outbox WHERE project_id = ? ORDER BY created_at, position")
      .all(projectId) as Array<Record<string, unknown>>).map(mapMessage);
  }

  markSent(projectId: string, key: string, now: Date): void {
    this.db.prepare("UPDATE energyiq_telegram_outbox SET sent_at = ?, attempts = attempts + 1, last_attempt_at = ?, last_error = NULL WHERE project_id = ? AND message_key = ?")
      .run(now.toISOString(), now.toISOString(), projectId, key);
  }

  markFailed(projectId: string, key: string, error: string, now: Date): void {
    this.db.prepare("UPDATE energyiq_telegram_outbox SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE project_id = ? AND message_key = ?")
      .run(now.toISOString(), error.slice(0, 300), projectId, key);
  }

  /** Clears outbox rows older than 30 days, sent or not. */
  prune(projectId: string, now: Date): void {
    this.db.prepare("DELETE FROM energyiq_telegram_outbox WHERE project_id = ? AND created_at < ?")
      .run(projectId, new Date(now.getTime() - KEEP_OUTBOX_MS).toISOString());
  }

  listLiveOffline(projectId: string): EnergyIqTelegramLiveOfflineRecord[] {
    return (this.db.prepare("SELECT * FROM energyiq_telegram_live_offline WHERE project_id = ? ORDER BY offline_since, meter_point_id")
      .all(projectId) as Array<Record<string, unknown>>).map((row) => ({
      projectId: String(row.project_id),
      meterPointId: String(row.meter_point_id),
      meterName: String(row.meter_name),
      offlineSince: String(row.offline_since),
      notifiedAt: String(row.notified_at),
    }));
  }

  recordLiveOffline(projectId: string, meters: ReadonlyArray<{ meterPointId: string; meterName: string; offlineSince: string }>, now: Date): void {
    const upsert = this.db.prepare(`
      INSERT INTO energyiq_telegram_live_offline (project_id, meter_point_id, meter_name, offline_since, notified_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, meter_point_id) DO UPDATE SET
        meter_name = excluded.meter_name, offline_since = excluded.offline_since, notified_at = excluded.notified_at
    `);
    for (const meter of meters) upsert.run(projectId, meter.meterPointId, meter.meterName, meter.offlineSince, now.toISOString());
  }

  clearLiveOffline(projectId: string, meterPointIds: readonly string[]): void {
    const remove = this.db.prepare("DELETE FROM energyiq_telegram_live_offline WHERE project_id = ? AND meter_point_id = ?");
    for (const id of meterPointIds) remove.run(projectId, id);
  }
}

const mapMessage = (row: Record<string, unknown>): EnergyIqTelegramMessageRecord => ({
  projectId: String(row.project_id),
  key: String(row.message_key),
  role: row.chat_role === "operations" ? "operations" : "alerts",
  text: String(row.body),
  createdAt: String(row.created_at),
  attempts: Number(row.attempts),
  ...(typeof row.last_error === "string" ? { lastError: row.last_error } : {}),
  ...(typeof row.sent_at === "string" ? { sentAt: row.sent_at } : {}),
});
