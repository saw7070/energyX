import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMetadataStore, migrateEnergyIqSavingsChecksVerification, migrateEnergyIqTargetsPeakDemand, type MetadataStore } from "./index.js";

describe("EnergyIQ targets store", () => {
  let root: string;
  let metadata: MetadataStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "energyiq-targets-"));
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  });
  afterEach(() => {
    metadata.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps a site's budget, carbon factor and overnight check, changing only what is given", () => {
    const targets = metadata.energyIq.targets;
    expect(targets.getTargets("site-a")).toEqual({ projectId: "site-a", overnight: { enabled: true, thresholdPct: 30 }, peak: { enabled: true, warnPct: 90 } });
    targets.setTargets("site-a", { budget: { monthlyAmount: 12000.456, currency: "SGD", monthlyKwh: 40000 } }, "user-1");
    targets.setTargets("site-a", { carbon: { kgCo2ePerKwh: 0.39, year: 2025, source: "Supplier" } }, "user-1");
    const saved = targets.setTargets("site-a", { overnight: { thresholdPct: 50 } }, "user-2");
    expect(saved).toMatchObject({
      budget: { monthlyAmount: 12000.46, currency: "SGD", monthlyKwh: 40000 },
      carbon: { basis: "custom", kgCo2ePerKwh: 0.39, year: 2025, source: "Supplier" },
      overnight: { enabled: true, thresholdPct: 50 },
      updatedBy: "user-2",
    });
    expect(targets.listProjectIdsWithBudget()).toEqual(["site-a"]);
    const cleared = targets.setTargets("site-a", { budget: null, carbon: null }, "user-1");
    expect(cleared.budget).toBeUndefined();
    expect(cleared.carbon).toBeUndefined();
    expect(() => targets.setTargets("site-a", { budget: { monthlyAmount: -1, currency: "SGD" } }, "user-1")).toThrow("ENERGYIQ_BUDGET_AMOUNT_INVALID");
    expect(() => targets.setTargets("site-a", { overnight: { thresholdPct: 5 } }, "user-1")).toThrow("ENERGYIQ_OVERNIGHT_THRESHOLD_INVALID");
  });

  it("keeps a site's peak demand limit and its own alert list, and refuses nonsense", () => {
    const targets = metadata.energyIq.targets;
    const saved = targets.setTargets("site-a", { peak: { limitKw: 120.04, warnPct: 95 }, alertEmails: [" Ops@Client.com", "ops@client.com", "fm@client.com"] }, "user-1");
    expect(saved.peak).toEqual({ enabled: true, limitKw: 120, warnPct: 95 });
    expect(saved.alertEmails).toEqual(["fm@client.com", "ops@client.com"]);
    // Changing one part keeps the rest; null removes the limit and returns alerts to the default people.
    expect(targets.setTargets("site-a", { peak: { enabled: false } }, "user-1").peak).toEqual({ enabled: false, limitKw: 120, warnPct: 95 });
    const cleared = targets.setTargets("site-a", { peak: { limitKw: null }, alertEmails: null }, "user-1");
    expect(cleared.peak).toEqual({ enabled: false, warnPct: 95 });
    expect(cleared.alertEmails).toBeUndefined();
    expect(() => targets.setTargets("site-a", { peak: { limitKw: -5 } }, "user-1")).toThrow("ENERGYIQ_PEAK_LIMIT_INVALID");
    expect(() => targets.setTargets("site-a", { peak: { warnPct: 30 } }, "user-1")).toThrow("ENERGYIQ_PEAK_WARN_PCT_INVALID");
    expect(() => targets.setTargets("site-a", { alertEmails: ["not an email"] }, "user-1")).toThrow("ENERGYIQ_ALERT_EMAILS_INVALID");
    expect(targets.recordAlert({ projectId: "site-a", key: "peak:2026-10:near", kind: "peak", payload: { peakKw: 110 } })).toBe(true);
  });

  it("upgrades an older database: adds the new columns and lets alerts be of kind peak, keeping old alerts", () => {
    const db = metadata.db;
    db.exec(`
      DROP TABLE energyiq_project_targets;
      DROP TABLE energyiq_target_alerts;
      CREATE TABLE energyiq_project_targets (project_id TEXT PRIMARY KEY, budget_json TEXT, carbon_json TEXT, overnight_json TEXT, updated_by TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE energyiq_target_alerts (project_id TEXT NOT NULL, alert_key TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('budget', 'overnight')), payload_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (project_id, alert_key));
      INSERT INTO energyiq_target_alerts VALUES ('site-a', 'budget:2026-10:over', 'budget', '{}', '2026-10-05T00:00:00.000Z');
    `);
    migrateEnergyIqTargetsPeakDemand(db);
    migrateEnergyIqTargetsPeakDemand(db);
    const targets = metadata.energyIq.targets;
    expect(targets.setTargets("site-a", { peak: { limitKw: 80 } }, "user-1").peak.limitKw).toBe(80);
    expect(targets.recordAlert({ projectId: "site-a", key: "peak:2026-10:over", kind: "peak", payload: {} })).toBe(true);
    expect(targets.listRecentAlerts("site-a", "2026-01-01T00:00:00.000Z").map((alert) => alert.key)).toContain("budget:2026-10:over");
  });

  it("keeps the changes recorded for proof of savings, newest change first", () => {
    const targets = metadata.energyIq.targets;
    const now = new Date("2026-11-10T00:00:00.000Z");
    targets.createSavingsCheck("site-a", { name: " Timer moved ", changeDate: "2026-10-01" }, "user-1", now);
    const led = targets.createSavingsCheck("site-a", { name: "LED fittings", changeDate: "2026-11-01", meterIds: ["m1", "m2", "m1"], note: "264E" }, "user-1", now);
    expect(led).toMatchObject({ name: "LED fittings", changeDate: "2026-11-01", meterIds: ["m1", "m2"], note: "264E", createdBy: "user-1" });
    expect(targets.listSavingsChecks("site-a").map((check) => check.name)).toEqual(["LED fittings", "Timer moved"]);
    // Planned work can be recorded ahead of time, up to a year; no further, and never a date that does not exist.
    expect(targets.createSavingsCheck("site-a", { name: "Smart lighting", changeDate: "2026-12-01" }, "user-1", now).changeDate).toBe("2026-12-01");
    expect(() => targets.createSavingsCheck("site-a", { name: "x", changeDate: "2027-11-12" }, "user-1", now)).toThrow("ENERGYIQ_SAVINGS_CHECK_DATE_INVALID");
    expect(() => targets.createSavingsCheck("site-a", { name: "x", changeDate: "2026-02-30" }, "user-1", now)).toThrow("ENERGYIQ_SAVINGS_CHECK_DATE_INVALID");
    expect(() => targets.createSavingsCheck("site-a", { name: "x", changeDate: "1 Nov" }, "user-1", now)).toThrow("ENERGYIQ_SAVINGS_CHECK_DATE_INVALID");
    expect(() => targets.createSavingsCheck("site-a", { name: " ", changeDate: "2026-11-01" }, "user-1", now)).toThrow("ENERGYIQ_SAVINGS_CHECK_NAME_REQUIRED");
    expect(targets.listSavingsChecks("site-a").map((check) => check.name)).toEqual(["Smart lighting", "LED fittings", "Timer moved"]);
    // Editing keeps who recorded it and when; a note left empty is removed.
    const edited = targets.updateSavingsCheck(led.id, { name: "LED fittings, 264E", changeDate: "2026-11-02", meterIds: ["m2"], note: " " }, now);
    expect(edited).toEqual({ id: led.id, projectId: "site-a", name: "LED fittings, 264E", changeDate: "2026-11-02", meterIds: ["m2"], createdBy: "user-1", createdAt: led.createdAt });
    expect(() => targets.updateSavingsCheck(led.id, { name: "", changeDate: "2026-11-02" }, now)).toThrow("ENERGYIQ_SAVINGS_CHECK_NAME_REQUIRED");
    expect(() => targets.updateSavingsCheck("missing", { name: "x", changeDate: "2026-11-02" }, now)).toThrow("ENERGYIQ_SAVINGS_CHECK_NOT_FOUND");
    expect(targets.deleteSavingsCheck(led.id)).toBe(true);
    expect(targets.listSavingsChecks("site-a")).toHaveLength(2);
  });

  it("keeps an optional expected saving and drops the saved baseline when the date or meters change", () => {
    const targets = metadata.energyIq.targets;
    const now = new Date("2026-11-10T00:00:00.000Z");
    const plain = targets.createSavingsCheck("site-a", { name: "Timer moved", changeDate: "2026-10-01", expectedKwhPerMonth: "" }, "user-1", now);
    expect(plain.expectedKwhPerMonth).toBeUndefined();
    const lights = targets.createSavingsCheck("site-a", { name: "Corridor lights: earlier night step-down", changeDate: "2026-11-01", meterIds: ["m1", "m2"], expectedKwhPerMonth: 412.34 }, "user-1", now);
    expect(lights.expectedKwhPerMonth).toBe(412.3);
    expect(() => targets.createSavingsCheck("site-a", { name: "x", changeDate: "2026-11-01", expectedKwhPerMonth: -5 }, "user-1", now)).toThrow("ENERGYIQ_SAVINGS_CHECK_EXPECTED_INVALID");
    expect(() => targets.createSavingsCheck("site-a", { name: "x", changeDate: "2026-11-01", expectedKwhPerMonth: "lots" }, "user-1", now)).toThrow("ENERGYIQ_SAVINGS_CHECK_EXPECTED_INVALID");

    const baseline = { key: "v1|2026-11-01|m1,m2", savedAt: now.toISOString(), model: { days: 28 } };
    targets.saveSavingsBaseline(lights.id, baseline);
    expect(targets.getSavingsCheck(lights.id)?.baseline).toEqual(baseline);
    // A new name, note or expected saving keeps the baseline; the meters in another order are the same meters.
    targets.updateSavingsCheck(lights.id, { name: "Corridor lights", changeDate: "2026-11-01", meterIds: ["m2", "m1"], note: "Blocks A–C", expectedKwhPerMonth: null }, now);
    const renamed = targets.getSavingsCheck(lights.id)!;
    expect(renamed).toMatchObject({ name: "Corridor lights", note: "Blocks A–C", baseline });
    expect(renamed.expectedKwhPerMonth).toBeUndefined();
    // Left out of an update, the expected saving stays as it was.
    targets.updateSavingsCheck(lights.id, { name: "Corridor lights", changeDate: "2026-11-01", meterIds: ["m1", "m2"], expectedKwhPerMonth: 300 }, now);
    targets.updateSavingsCheck(lights.id, { name: "Corridor lights", changeDate: "2026-11-01", meterIds: ["m1", "m2"] }, now);
    expect(targets.getSavingsCheck(lights.id)?.expectedKwhPerMonth).toBe(300);
    // Another date, or other meters, is measured against a new baseline.
    targets.updateSavingsCheck(lights.id, { name: "Corridor lights", changeDate: "2026-11-02", meterIds: ["m1", "m2"] }, now);
    expect(targets.getSavingsCheck(lights.id)?.baseline).toBeUndefined();
    targets.saveSavingsBaseline(lights.id, baseline);
    targets.updateSavingsCheck(lights.id, { name: "Corridor lights", changeDate: "2026-11-02", meterIds: ["m1"] }, now);
    expect(targets.getSavingsCheck(lights.id)?.baseline).toBeUndefined();
  });

  it("adds the expected saving and saved baseline to a table made before migration 0066, twice safely", () => {
    const db = metadata.db;
    db.exec(`
      DROP TABLE energyiq_savings_checks;
      CREATE TABLE energyiq_savings_checks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, change_date TEXT NOT NULL, meter_ids_json TEXT NOT NULL, note TEXT, created_by TEXT, created_at TEXT NOT NULL);
      INSERT INTO energyiq_savings_checks VALUES ('savings-check-old', 'site-a', 'LED fittings', '2026-10-05', '[]', NULL, 'user-1', '2026-10-06T00:00:00.000Z');
    `);
    migrateEnergyIqSavingsChecksVerification(db);
    migrateEnergyIqSavingsChecksVerification(db);
    const targets = metadata.energyIq.targets;
    expect(targets.getSavingsCheck("savings-check-old")).toEqual({ id: "savings-check-old", projectId: "site-a", name: "LED fittings", changeDate: "2026-10-05", meterIds: [], createdBy: "user-1", createdAt: "2026-10-06T00:00:00.000Z" });
    expect(targets.updateSavingsCheck("savings-check-old", { name: "LED fittings", changeDate: "2026-10-05", expectedKwhPerMonth: 300 }).expectedKwhPerMonth).toBe(300);
  });

  it("records each alert once and lists recent ones newest first", () => {
    const targets = metadata.energyIq.targets;
    expect(targets.recordAlert({ projectId: "site-a", key: "budget:2026-10:at-risk", kind: "budget", payload: { forecast: 13000 }, now: new Date("2026-10-05T00:00:00Z") })).toBe(true);
    expect(targets.recordAlert({ projectId: "site-a", key: "budget:2026-10:at-risk", kind: "budget", payload: {}, now: new Date("2026-10-06T00:00:00Z") })).toBe(false);
    targets.recordAlert({ projectId: "site-a", key: "overnight:2026-10-06", kind: "overnight", payload: { nightKw: 4 }, now: new Date("2026-10-07T00:00:00Z") });
    expect(targets.listRecentAlerts("site-a", "2026-10-01T00:00:00Z").map((alert) => alert.key)).toEqual(["overnight:2026-10-06", "budget:2026-10:at-risk"]);
    expect(targets.listRecentAlerts("site-a", "2026-10-06T00:00:00Z")).toHaveLength(1);
  });

  it("saves report schedules and records one delivery per period", () => {
    const targets = metadata.energyIq.targets;
    const schedule = targets.createSchedule("workspace-1", { name: " Monthly summary ", frequency: "monthly", recipientUserIds: ["u1", "u1", "u2"] }, "u1");
    expect(schedule).toMatchObject({ name: "Monthly summary", frequency: "monthly", projectIds: [], recipientUserIds: ["u1", "u2"], localHour: 8, timezone: "Asia/Singapore", enabled: true });
    expect(targets.updateSchedule(schedule.id, { name: undefined, frequency: undefined, recipientUserIds: undefined, enabled: false }).enabled).toBe(false);
    expect(targets.listEnabledSchedules()).toEqual([]);
    expect(() => targets.createSchedule("workspace-1", { name: "x", frequency: "daily", recipientUserIds: ["u1"] }, "u1")).toThrow("ENERGYIQ_REPORT_SCHEDULE_FREQUENCY_INVALID");
    expect(() => targets.createSchedule("workspace-1", { name: "x", frequency: "weekly", recipientUserIds: [] }, "u1")).toThrow("ENERGYIQ_REPORT_SCHEDULE_RECIPIENTS_REQUIRED");
    targets.recordDelivery({ scheduleId: schedule.id, periodKey: "2026-09", status: "failed", recipientCount: 2, error: "SMTP down" });
    const delivered = targets.recordDelivery({ scheduleId: schedule.id, periodKey: "2026-09", status: "sent", recipientCount: 2 });
    expect(delivered).toMatchObject({ status: "sent", attempts: 2, recipientCount: 2 });
    expect(delivered.lastError).toBeUndefined();
    expect(targets.deleteSchedule(schedule.id)).toBe(true);
    expect(targets.findDelivery(schedule.id, "2026-09")).toBeUndefined();
  });
});
