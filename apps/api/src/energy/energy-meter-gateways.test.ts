import { createMetadataStore, EnergyIqLiveMeterStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { GATEWAY_LINK_MAX_CALLS, GATEWAY_LINK_REFRESH_MS, gatewayLookupDetails, liveDeviceRef, readMeterGateways, refreshGatewayLinks, type GatewayListDevice } from "./energy-meter-gateways.js";

const T0 = Date.parse("2026-12-10T02:00:00.000Z");
const SITE = "site-a";
const bindings = [
  { meterPointId: "lift", deviceId: "zigbeemeter01" },
  { meterPointId: "pump", deviceId: "zigbeemeter02" },
  { meterPointId: "main", deviceId: "wifimeter0001" },
];
const gateway = (id: string, name: string, extra: Partial<GatewayListDevice> = {}): GatewayListDevice => ({ id, name, category: "wg2", online: true, ...extra });
const meter = (id: string, extra: Partial<GatewayListDevice> = {}): GatewayListDevice => ({ id, name: id, category: "zndb", online: true, ...extra });

describe("Meter gateways", () => {
  it("says what the device list held when a gateway cannot be found, without device IDs or names", () => {
    const devices = [
      meter("zigbeemeter01", { name: "Lift L17", sub: true, productName: "Smart Meter" }),
      meter("zigbeemeter02", { name: "Pump room", productName: "Smart Meter" }),
      { id: "otherdevice01", name: "Office gateway", category: "dj", online: true, productName: "Zigbee Hub Pro" },
      gateway("gatewaydev009", "Riser gateway", { sub: true, productName: "多模网关" }),
    ];
    const details = gatewayLookupDetails({ projectId: SITE, devices, bound: new Set(["zigbeemeter01", "zigbeemeter02", "wifimeter0001"]), candidates: 0, calls: 0, canAskGateways: true });
    expect(details).toMatchObject({
      project_id: SITE, devices: 4, meters_bound: 3, meters_listed: 2,
      categories: { zndb: 2, dj: 1, wg2: 1 }, meter_categories: { zndb: 2 }, meter_sub: { true: 1, missing: 1 }, gateway_sub: { true: 1 },
      gateway_named: 0, other_products: ["Zigbee Hub Pro", "多模网关"], gateway_candidates: 0, sub_device_calls: 0, can_ask_gateways: true,
    });
    const text = JSON.stringify(details);
    for (const secret of ["zigbeemeter01", "zigbeemeter02", "otherdevice01", "gatewaydev009", "Lift L17", "Pump room", "Office gateway", "Riser gateway"]) expect(text).not.toContain(secret);
  });

  it("links each meter to the gateway Tuya names on the device list, without asking for sub-devices", async () => {
    await withDb(async (db) => {
      const listSubDevices = vi.fn(async () => [] as string[]);
      const result = await refreshGatewayLinks({
        db, projectId: SITE, bindings, listSubDevices, now: T0,
        devices: [
          gateway("gatewaydev001", "Gateway 264F board"),
          meter("zigbeemeter01", { sub: true, gatewayId: "gatewaydev001" }),
          meter("zigbeemeter02", { sub: true, gatewayId: "gatewaydev001" }),
          meter("wifimeter0001", { sub: false }),
        ],
      });
      expect(result).toEqual({ refreshed: true, linked: 2, calls: 0 });
      expect(listSubDevices).not.toHaveBeenCalled();
      expect(new EnergyIqLiveMeterStore(db).listGatewayLinks(SITE).map(({ meterPointId, gatewayDeviceId, gatewayName }) => ({ meterPointId, gatewayDeviceId, gatewayName }))).toEqual([
        { meterPointId: "lift", gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" },
        { meterPointId: "main", gatewayDeviceId: undefined, gatewayName: undefined },
        { meterPointId: "pump", gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" },
      ]);
      // The alerts know the gateway by an opaque ref, never its device ID.
      const gateways = readMeterGateways(db, SITE);
      expect(gateways.get("lift")).toEqual({ key: liveDeviceRef(SITE, "gatewaydev001"), name: "Gateway 264F board" });
      expect(JSON.stringify([...gateways])).not.toContain("gatewaydev001");
      expect(gateways.has("main")).toBe(false);

      // A gateway Tuya has no name for is listed under its ID: linked, but never named by it.
      await refreshGatewayLinks({
        db, projectId: "site-b", bindings: bindings.slice(0, 1), now: T0,
        devices: [gateway("gatewaydev009", "gatewaydev009"), meter("zigbeemeter01", { sub: true, gatewayId: "gatewaydev009" })],
      });
      expect(readMeterGateways(db, "site-b").get("lift")).toEqual({ key: liveDeviceRef("site-b", "gatewaydev009") });
    });
  });

  it("asks the account's gateways for their sub-devices, stops once every meter is placed, and does it about once a day", async () => {
    await withDb(async (db) => {
      const subDevices: Record<string, string[]> = { gatewaydev001: ["zigbeemeter01"], gatewaydev002: ["zigbeemeter02", "otherdevice9"], gatewaydev003: ["zigbeemeter09"] };
      const listSubDevices = vi.fn(async (id: string) => subDevices[id] ?? []);
      const devices = [
        gateway("gatewaydev001", "Level 1 gateway"),
        gateway("gatewaydev002", "Plant room gateway"),
        gateway("gatewaydev003", "Spare gateway"),
        meter("zigbeemeter01", { sub: true }),
        meter("zigbeemeter02", { sub: true }),
        meter("wifimeter0001", { sub: false }),
      ];
      const refresh = (now: number) => refreshGatewayLinks({ db, projectId: SITE, bindings, devices, listSubDevices, now });

      expect(await refresh(T0)).toEqual({ refreshed: true, linked: 2, calls: 2 });
      expect(listSubDevices.mock.calls.map(([id]) => id)).toEqual(["gatewaydev001", "gatewaydev002"]);
      expect(readMeterGateways(db, SITE).get("pump")).toMatchObject({ name: "Plant room gateway" });
      // Not again within the day.
      expect(await refresh(T0 + 15 * 60_000)).toEqual({ refreshed: false, linked: 0, calls: 0 });
      expect(await refresh(T0 + GATEWAY_LINK_REFRESH_MS)).toMatchObject({ refreshed: true });
      expect(listSubDevices).toHaveBeenCalledTimes(4);
    });
  });

  it("asks gateways that Tuya's list marks as sub-devices, by category first, then by product name", async () => {
    await withDb(async (db) => {
      // As on the first live sites: every wg2 gateway comes with `sub: true`, like the meters behind it.
      const subDevices: Record<string, string[]> = { gatewaydev001: [], gatewaydev002: ["zigbeemeter01"], namedhub0001: ["zigbeemeter02"] };
      const listSubDevices = vi.fn(async (id: string) => subDevices[id] ?? []);
      const devices = [
        { id: "namedhub0001", name: "Lobby hub", category: "qt", productName: "MW805Z Gateway", online: true, sub: true },
        gateway("gatewaydev001", "Spare gateway", { sub: true, productName: "多模网关" }),
        gateway("gatewaydev002", "Level 17 gateway", { sub: true, productName: "多模工程网关" }),
        { id: "plainplug001", name: "Kettle plug", category: "cz", productName: "Smart Plug", online: true, sub: true },
        meter("zigbeemeter01", { sub: true }),
        meter("zigbeemeter02", { sub: true }),
      ];
      expect(await refreshGatewayLinks({ db, projectId: SITE, bindings: bindings.slice(0, 2), devices, listSubDevices, now: T0 }))
        .toEqual({ refreshed: true, linked: 2, calls: 3 });
      expect(listSubDevices.mock.calls.map(([id]) => id)).toEqual(["gatewaydev001", "gatewaydev002", "namedhub0001"]);
      expect(readMeterGateways(db, SITE).get("lift")).toMatchObject({ name: "Level 17 gateway" });
      expect(readMeterGateways(db, SITE).get("pump")).toMatchObject({ name: "Lobby hub" });
    });
  });

  it("keeps the links it had when a gateway cannot be asked, and asks no more than ten gateways", async () => {
    await withDb(async (db) => {
      const devices = [gateway("gatewaydev001", "Level 1 gateway"), meter("zigbeemeter01", { sub: true }), meter("zigbeemeter02", { sub: true })];
      await refreshGatewayLinks({ db, projectId: SITE, bindings: bindings.slice(0, 2), devices, listSubDevices: async () => ["zigbeemeter01", "zigbeemeter02"], now: T0 });
      expect(readMeterGateways(db, SITE).size).toBe(2);

      // A day later the gateway cannot be read: the meters stay linked to it.
      const failing = vi.fn(async () => { throw new Error("ENERGYIQ_TUYA_API_ERROR:2001"); });
      expect(await refreshGatewayLinks({ db, projectId: SITE, bindings: bindings.slice(0, 2), devices, listSubDevices: failing, now: T0 + GATEWAY_LINK_REFRESH_MS })).toMatchObject({ refreshed: true, linked: 2 });
      expect(readMeterGateways(db, SITE).get("lift")).toMatchObject({ name: "Level 1 gateway" });

      // A refused account stops at the first gateway; otherwise at most ten are asked.
      const many = Array.from({ length: 14 }, (_, index) => gateway(`gatewaydev${String(index).padStart(3, "0")}`, `Gateway ${index}`));
      const refused = vi.fn(async () => { throw new Error("ENERGYIQ_TUYA_API_ERROR:1106"); });
      await refreshGatewayLinks({ db, projectId: "site-b", bindings, devices: many, listSubDevices: refused, now: T0 });
      expect(refused).toHaveBeenCalledTimes(1);
      const empty = vi.fn(async () => [] as string[]);
      await refreshGatewayLinks({ db, projectId: "site-c", bindings, devices: many, listSubDevices: empty, now: T0 });
      expect(empty).toHaveBeenCalledTimes(GATEWAY_LINK_MAX_CALLS);
    });
  });
});

const withDb = async (run: (db: ReturnType<typeof createMetadataStore>["db"]) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "energy-meter-gateways-"));
  const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  try {
    await run(metadata.db);
  } finally {
    metadata.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};
