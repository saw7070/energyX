import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createMetadataStore, ENERGYIQ_VOLTAGE_ALERT_DEFAULTS, EnergyIqLiveMeterStore } from "./index.js";

const withStore = (run: (metadata: ReturnType<typeof createMetadataStore>, store: EnergyIqLiveMeterStore) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "metadata-live-meter-"));
  const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  try {
    run(metadata, new EnergyIqLiveMeterStore(metadata.db));
  } finally {
    metadata.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 10, 12, minutes));

describe("Live meter store: voltage and gateways", () => {
  it("keeps each meter's latest voltage per phase, one or three phases", () => {
    withStore((metadata, store) => {
      expect(metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0065_energyiq_meter_voltage_and_gateways'").get()).toBeDefined();
      store.recordVoltages("site-a", [
        { meterPointId: "lift", volts: [231.4], reportedAt: "2026-12-10T11:58:00.000Z" },
        { meterPointId: "ahu", volts: [229, null, 231] },
        // Neither one phase nor three: not kept.
        { meterPointId: "odd", volts: [230, 231] },
      ], at(0));
      store.recordVoltages("site-a", [{ meterPointId: "lift", volts: [205] }], at(15));
      store.recordVoltages("site-b", [{ meterPointId: "lift", volts: [240] }], at(15));

      expect(store.listVoltages("site-a")).toEqual([
        { projectId: "site-a", meterPointId: "ahu", volts: [229, null, 231], readAt: at(0).toISOString() },
        { projectId: "site-a", meterPointId: "lift", volts: [205], readAt: at(15).toISOString() },
      ]);
    });
  });

  it("keeps each check's lowest phase for the time asked, oldest first", () => {
    withStore((_metadata, store) => {
      store.recordVoltageSamples("site-a", at(0), [{ meterPointId: "lift", lowestVolts: 205, online: true }], at(-60));
      store.recordVoltageSamples("site-a", at(15), [
        { meterPointId: "lift", lowestVolts: 203.5, reportedAt: "2026-12-10T12:10:00.000Z", online: true },
        { meterPointId: "ahu", lowestVolts: 201, lowestPhase: 2, online: true },
        { meterPointId: "pump", lowestVolts: null, online: false },
      ], at(-60));
      // A check later than the time kept clears the older ones.
      store.recordVoltageSamples("site-a", at(30), [{ meterPointId: "lift", lowestVolts: 230 }], at(10));

      const samples = store.readVoltageSamples("site-a", at(-600));
      expect(samples.get("lift")).toEqual([
        { meterPointId: "lift", polledAt: at(15).toISOString(), reportedAt: "2026-12-10T12:10:00.000Z", lowestVolts: 203.5, online: true },
        { meterPointId: "lift", polledAt: at(30).toISOString(), lowestVolts: 230 },
      ]);
      expect(samples.get("ahu")).toEqual([{ meterPointId: "ahu", polledAt: at(15).toISOString(), lowestVolts: 201, lowestPhase: 2, online: true }]);
      expect(samples.get("pump")).toEqual([{ meterPointId: "pump", polledAt: at(15).toISOString(), lowestVolts: null, online: false }]);
      expect(store.readVoltageSamples("site-b", at(-600)).size).toBe(0);
    });
  });

  it("replaces a site's gateway links as a whole, and keeps a name only with a gateway", () => {
    withStore((_metadata, store) => {
      store.replaceGatewayLinks("site-a", [
        { meterPointId: "lift", gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" },
        { meterPointId: "pump", gatewayName: "ignored without a gateway" },
        { meterPointId: "old" },
      ], at(0));
      store.replaceGatewayLinks("site-b", [{ meterPointId: "lift", gatewayDeviceId: "gatewaydev009" }], at(0));
      expect(store.listGatewayLinks("site-a")).toEqual([
        { projectId: "site-a", meterPointId: "lift", gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board", checkedAt: at(0).toISOString() },
        { projectId: "site-a", meterPointId: "old", checkedAt: at(0).toISOString() },
        { projectId: "site-a", meterPointId: "pump", checkedAt: at(0).toISOString() },
      ]);

      store.replaceGatewayLinks("site-a", [{ meterPointId: "lift", gatewayDeviceId: "gatewaydev002" }], at(30));
      expect(store.listGatewayLinks("site-a")).toEqual([{ projectId: "site-a", meterPointId: "lift", gatewayDeviceId: "gatewaydev002", checkedAt: at(30).toISOString() }]);
      expect(store.listGatewayLinks("site-b")).toHaveLength(1);
    });
  });

  it("reads the low-voltage defaults until a site changes them, and refuses levels that make no sense", () => {
    withStore((_metadata, store) => {
      expect(store.getVoltageAlertSettings("site-a")).toEqual({ projectId: "site-a", ...ENERGYIQ_VOLTAGE_ALERT_DEFAULTS });
      expect(ENERGYIQ_VOLTAGE_ALERT_DEFAULTS).toEqual({ enabled: true, lowVolts: 207, clearVolts: 216, minutes: 10 });

      expect(store.setVoltageAlertSettings("site-a", { lowVolts: 200.04, minutes: 20 }, "manager", at(0))).toEqual({
        projectId: "site-a", enabled: true, lowVolts: 200, clearVolts: 216, minutes: 20, updatedAt: at(0).toISOString(), updatedBy: "manager",
      });
      expect(store.setVoltageAlertSettings("site-a", { enabled: false }, "manager", at(5))).toMatchObject({ enabled: false, lowVolts: 200, minutes: 20 });

      for (const patch of [
        { enabled: "yes" },
        { lowVolts: 216 }, // not below the back-to-normal level
        { clearVolts: 199 },
        { lowVolts: 100 },
        { clearVolts: 260 },
        { lowVolts: Number.NaN },
        { minutes: 2 },
        { minutes: 15.5 },
        { minutes: 181 },
        { lowVolts: "207" },
      ]) {
        expect(() => store.setVoltageAlertSettings("site-a", patch, "manager")).toThrow("ENERGYIQ_VOLTAGE_ALERT_SETTINGS_INVALID");
      }
      expect(store.getVoltageAlertSettings("site-a")).toMatchObject({ enabled: false, lowVolts: 200, clearVolts: 216, minutes: 20 });
      expect(store.getVoltageAlertSettings("site-b")).toMatchObject(ENERGYIQ_VOLTAGE_ALERT_DEFAULTS);
    });
  });
});
