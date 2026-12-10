import type { DatabaseSync } from "node:sqlite";

/**
 * What the 15-minute live check learns about each live meter besides its energy:
 * - its voltage: the latest value per phase (one for a single-phase meter, A, B and C for a three-phase one), and each
 *   check's lowest phase for a few hours, which is enough to tell a voltage that stays low from a dip. Nothing older is
 *   kept, so voltage never outlasts any client's reading-retention limit (the shortest is 3 months).
 * - which Tuya gateway the meter reaches the cloud through (a Zigbee meter is a sub-device of its gateway), refreshed
 *   about once a day. Meters with no gateway (Wi-Fi meters), or whose gateway Tuya did not say, keep an empty link.
 * - each site's low-voltage alert settings.
 *
 * Gateway device IDs stay on the server, like the meters' own device IDs: nothing here is sent to the browser as is.
 */

export type EnergyIqLiveVoltageRecord = {
  projectId: string;
  meterPointId: string;
  /** Volts per phase, phase A first; null for a phase that could not be read. One entry, or three. */
  volts: Array<number | null>;
  /** When the meter sent the value, as Tuya holds it. */
  reportedAt?: string;
  /** When the live check read it. */
  readAt: string;
};

export type EnergyIqLiveVoltageSample = {
  meterPointId: string;
  polledAt: string;
  reportedAt?: string;
  /** The lowest phase with supply at that check; null when the meter gave no voltage (offline, or not readable). */
  lowestVolts: number | null;
  /** Which phase was lowest, 0 for A; absent for a single-phase meter. */
  lowestPhase?: number;
  /** Whether Tuya had the meter online at that check; absent when the status check failed. */
  online?: boolean;
};

export type EnergyIqMeterGatewayLink = {
  projectId: string;
  meterPointId: string;
  /** The gateway's Tuya device ID. Server only. */
  gatewayDeviceId?: string;
  /** The gateway's name in Tuya, when the account lists it. */
  gatewayName?: string;
  checkedAt: string;
};

export type EnergyIqVoltageAlertSettings = {
  projectId: string;
  enabled: boolean;
  /** Voltage below this, on any phase with supply, counts as low. */
  lowVolts: number;
  /** A low-voltage alert is over once every phase is back at or above this. */
  clearVolts: number;
  /** How long the voltage must stay low before it is an alert. */
  minutes: number;
  updatedAt?: string;
  updatedBy?: string;
};

/** 230 V nominal: an alert below 207 V (−10%) for 10 minutes, over once back at 216 V. */
export const ENERGYIQ_VOLTAGE_ALERT_DEFAULTS = { enabled: true, lowVolts: 207, clearVolts: 216, minutes: 10 } as const;
/** The bounds a site's settings must stay within. */
export const ENERGYIQ_VOLTAGE_ALERT_LIMITS = { minVolts: 150, maxVolts: 250, minMinutes: 5, maxMinutes: 180 } as const;

/**
 * Migration 0065: each live meter's latest voltage and its recent checks, each site's low-voltage alert settings, and
 * which Tuya gateway each meter is behind. Safe to run again.
 */
export const migrateEnergyIqMeterVoltageAndGateways = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS energyiq_live_voltage (
      project_id TEXT NOT NULL,
      meter_point_id TEXT NOT NULL,
      volts_a REAL,
      volts_b REAL,
      volts_c REAL,
      phases INTEGER NOT NULL CHECK (phases IN (1, 3)),
      reported_at TEXT,
      read_at TEXT NOT NULL,
      PRIMARY KEY (project_id, meter_point_id)
    );
    CREATE TABLE IF NOT EXISTS energyiq_live_voltage_samples (
      project_id TEXT NOT NULL,
      meter_point_id TEXT NOT NULL,
      polled_at TEXT NOT NULL,
      reported_at TEXT,
      lowest_volts REAL,
      lowest_phase INTEGER,
      online INTEGER,
      PRIMARY KEY (project_id, meter_point_id, polled_at)
    );
    CREATE INDEX IF NOT EXISTS idx_energyiq_live_voltage_samples_polled
      ON energyiq_live_voltage_samples(project_id, polled_at);
    CREATE TABLE IF NOT EXISTS energyiq_meter_gateways (
      project_id TEXT NOT NULL,
      meter_point_id TEXT NOT NULL,
      gateway_device_id TEXT,
      gateway_name TEXT,
      checked_at TEXT NOT NULL,
      PRIMARY KEY (project_id, meter_point_id)
    );
    CREATE TABLE IF NOT EXISTS energyiq_voltage_alert_settings (
      project_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      low_volts REAL NOT NULL,
      clear_volts REAL NOT NULL,
      min_minutes INTEGER NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
  `);
};

export class EnergyIqLiveMeterStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Keeps each meter's latest voltage; meters not given keep what they had. */
  recordVoltages(projectId: string, readings: ReadonlyArray<{ meterPointId: string; volts: ReadonlyArray<number | null>; reportedAt?: string }>, readAt: Date): void {
    const upsert = this.db.prepare(`
      INSERT INTO energyiq_live_voltage (project_id, meter_point_id, volts_a, volts_b, volts_c, phases, reported_at, read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, meter_point_id) DO UPDATE SET
        volts_a = excluded.volts_a, volts_b = excluded.volts_b, volts_c = excluded.volts_c,
        phases = excluded.phases, reported_at = excluded.reported_at, read_at = excluded.read_at
    `);
    for (const reading of readings) {
      if (reading.volts.length !== 1 && reading.volts.length !== 3) continue;
      const [a = null, b = null, c = null] = reading.volts.map((value) => (value === null || !Number.isFinite(value) ? null : value));
      upsert.run(projectId, reading.meterPointId, a, b, c, reading.volts.length, reading.reportedAt ?? null, readAt.toISOString());
    }
  }

  listVoltages(projectId: string): EnergyIqLiveVoltageRecord[] {
    return (this.db.prepare("SELECT * FROM energyiq_live_voltage WHERE project_id = ? ORDER BY meter_point_id")
      .all(projectId) as Array<Record<string, unknown>>).map((row) => ({
      projectId: String(row.project_id),
      meterPointId: String(row.meter_point_id),
      volts: (Number(row.phases) === 3 ? [row.volts_a, row.volts_b, row.volts_c] : [row.volts_a]).map((value) => (value === null ? null : Number(value))),
      ...(typeof row.reported_at === "string" ? { reportedAt: row.reported_at } : {}),
      readAt: String(row.read_at),
    }));
  }

  /** Keeps one live check's lowest phase per meter, and clears checks older than `keepFrom`. */
  recordVoltageSamples(projectId: string, polledAt: Date, samples: ReadonlyArray<Omit<EnergyIqLiveVoltageSample, "polledAt">>, keepFrom: Date): void {
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO energyiq_live_voltage_samples (project_id, meter_point_id, polled_at, reported_at, lowest_volts, lowest_phase, online)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const sample of samples) {
      const volts = sample.lowestVolts !== null && Number.isFinite(sample.lowestVolts) ? sample.lowestVolts : null;
      insert.run(
        projectId, sample.meterPointId, polledAt.toISOString(), sample.reportedAt ?? null, volts,
        volts === null || sample.lowestPhase === undefined ? null : sample.lowestPhase,
        sample.online === undefined ? null : sample.online ? 1 : 0,
      );
    }
    this.db.prepare("DELETE FROM energyiq_live_voltage_samples WHERE project_id = ? AND polled_at < ?").run(projectId, keepFrom.toISOString());
  }

  /** Each meter's checks from `from` on, oldest first. */
  readVoltageSamples(projectId: string, from: Date): Map<string, EnergyIqLiveVoltageSample[]> {
    const rows = this.db.prepare(`
      SELECT * FROM energyiq_live_voltage_samples WHERE project_id = ? AND polled_at >= ? ORDER BY meter_point_id, polled_at
    `).all(projectId, from.toISOString()) as Array<Record<string, unknown>>;
    const byMeter = new Map<string, EnergyIqLiveVoltageSample[]>();
    for (const row of rows) {
      const meterPointId = String(row.meter_point_id);
      const sample: EnergyIqLiveVoltageSample = {
        meterPointId,
        polledAt: String(row.polled_at),
        ...(typeof row.reported_at === "string" ? { reportedAt: row.reported_at } : {}),
        lowestVolts: row.lowest_volts === null ? null : Number(row.lowest_volts),
        ...(row.lowest_phase === null ? {} : { lowestPhase: Number(row.lowest_phase) }),
        ...(row.online === null ? {} : { online: Number(row.online) === 1 }),
      };
      const list = byMeter.get(meterPointId);
      if (list) list.push(sample);
      else byMeter.set(meterPointId, [sample]);
    }
    return byMeter;
  }

  listGatewayLinks(projectId: string): EnergyIqMeterGatewayLink[] {
    return (this.db.prepare("SELECT * FROM energyiq_meter_gateways WHERE project_id = ? ORDER BY meter_point_id")
      .all(projectId) as Array<Record<string, unknown>>).map((row) => ({
      projectId: String(row.project_id),
      meterPointId: String(row.meter_point_id),
      ...(typeof row.gateway_device_id === "string" && row.gateway_device_id ? { gatewayDeviceId: row.gateway_device_id } : {}),
      ...(typeof row.gateway_name === "string" && row.gateway_name ? { gatewayName: row.gateway_name } : {}),
      checkedAt: String(row.checked_at),
    }));
  }

  /** Replaces the site's gateway links with these: one per meter the live check reads, the others are cleared. */
  replaceGatewayLinks(projectId: string, links: ReadonlyArray<{ meterPointId: string; gatewayDeviceId?: string; gatewayName?: string }>, checkedAt: Date): void {
    this.db.prepare("DELETE FROM energyiq_meter_gateways WHERE project_id = ?").run(projectId);
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO energyiq_meter_gateways (project_id, meter_point_id, gateway_device_id, gateway_name, checked_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const link of links) {
      insert.run(projectId, link.meterPointId, link.gatewayDeviceId ?? null, link.gatewayDeviceId ? link.gatewayName?.slice(0, 120) ?? null : null, checkedAt.toISOString());
    }
  }

  getVoltageAlertSettings(projectId: string): EnergyIqVoltageAlertSettings {
    const row = this.db.prepare("SELECT * FROM energyiq_voltage_alert_settings WHERE project_id = ?").get(projectId) as Record<string, unknown> | undefined;
    if (!row) return { projectId, ...ENERGYIQ_VOLTAGE_ALERT_DEFAULTS };
    return {
      projectId,
      enabled: Number(row.enabled) !== 0,
      lowVolts: Number(row.low_volts),
      clearVolts: Number(row.clear_volts),
      minutes: Number(row.min_minutes),
      updatedAt: String(row.updated_at),
      ...(typeof row.updated_by === "string" ? { updatedBy: row.updated_by } : {}),
    };
  }

  /**
   * Changes only the parts given. Voltages are between 150 V and 250 V, rounded to one decimal place, with the
   * back-to-normal level above the low level; minutes are whole, from 5 to 180. Throws
   * ENERGYIQ_VOLTAGE_ALERT_SETTINGS_INVALID.
   */
  setVoltageAlertSettings(projectId: string, patch: { enabled?: unknown; lowVolts?: unknown; clearVolts?: unknown; minutes?: unknown }, userId: string, now = new Date()): EnergyIqVoltageAlertSettings {
    const current = this.getVoltageAlertSettings(projectId);
    const invalid = (): never => { throw new Error("ENERGYIQ_VOLTAGE_ALERT_SETTINGS_INVALID"); };
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") invalid();
    const volts = (value: unknown, fallback: number): number => {
      if (value === undefined) return fallback;
      if (typeof value !== "number" || !Number.isFinite(value)) return invalid();
      const rounded = Math.round(value * 10) / 10;
      return rounded >= ENERGYIQ_VOLTAGE_ALERT_LIMITS.minVolts && rounded <= ENERGYIQ_VOLTAGE_ALERT_LIMITS.maxVolts ? rounded : invalid();
    };
    const lowVolts = volts(patch.lowVolts, current.lowVolts);
    const clearVolts = volts(patch.clearVolts, current.clearVolts);
    if (clearVolts <= lowVolts) invalid();
    const minutes = patch.minutes === undefined ? current.minutes : patch.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < ENERGYIQ_VOLTAGE_ALERT_LIMITS.minMinutes || minutes > ENERGYIQ_VOLTAGE_ALERT_LIMITS.maxMinutes) invalid();
    const enabled = typeof patch.enabled === "boolean" ? patch.enabled : current.enabled;
    this.db.prepare(`
      INSERT INTO energyiq_voltage_alert_settings (project_id, enabled, low_volts, clear_volts, min_minutes, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        enabled = excluded.enabled, low_volts = excluded.low_volts, clear_volts = excluded.clear_volts,
        min_minutes = excluded.min_minutes, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).run(projectId, enabled ? 1 : 0, lowVolts, clearVolts, minutes as number, userId, now.toISOString());
    return this.getVoltageAlertSettings(projectId);
  }
}
