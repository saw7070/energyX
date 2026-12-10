import { createMetadataStore, EnergyIqLiveMeterStore, EnergyIqTelegramStore, type EnergyIqLiveVoltageSample } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { ConfigApiContext } from "../routes/types.js";
import { handleEnergyApiRequest } from "./energy-api.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import { livePublishedMeters } from "./energy-live-readings.js";
import { recordLiveVoltages } from "./energy-live-voltage.js";
import { MeterAlertStore } from "./energy-meter-alert-store.js";
import { liveDeviceRef } from "./energy-meter-gateways.js";
import { readSiteAlerts } from "./energy-site-alerts.js";
import type { TelegramDelivery } from "./energy-telegram-delivery.js";
import { evaluateVoltageAlerts, runVoltageAlerts, voltageAlertsEnabled } from "./energy-voltage-alerts.js";
import { TUYA_OFFICE_PROJECT_ID as PROJECT, TUYA_OFFICE_WORKSPACE_ID as WORKSPACE } from "./tuya-office-project.js";

// 10:00 Singapore time.
const T0 = Date.parse("2026-10-02T02:00:00.000Z");
const MIN = 60_000;
const ALERTS = "-1003333333333";
const PUBLIC = "https://energyx.example.test";
const BLOCK = ["panel-a-total", "panel-a-lighting", "panel-a-meter-03"];

const withMetadata = async (run: (metadata: ReturnType<typeof createMetadataStore>) => void | Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "energy-voltage-alerts-"));
  const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  try {
    ensureEnergyIqBootstrap(metadata);
    await run(metadata);
  } finally {
    metadata.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

const fakeTelegram = () => {
  const sent: Array<{ chatId: string; text: string }> = [];
  const telegram: TelegramDelivery & { sent: typeof sent } = { enabled: true, sent, async send(chatId, text) { sent.push({ chatId, text }); } };
  return telegram;
};

/** One live check: each meter's voltage (one phase, or three), or offline. */
const check = (metadata: ReturnType<typeof createMetadataStore>, at: number, volts: Record<string, number | number[] | "offline">) => recordLiveVoltages({
  db: metadata.db, projectId: PROJECT, polledAt: at,
  samples: Object.entries(volts).map(([meterPointId, value]) => (value === "offline"
    ? { meterPointId, online: false, voltage: { phases: [230] } }
    : { meterPointId, online: true, voltage: { phases: Array.isArray(value) ? value : [value] } })),
});

const sample = (meterPointId: string, minutes: number, lowestVolts: number | null, online = true): EnergyIqLiveVoltageSample =>
  ({ meterPointId, polledAt: new Date(T0 + minutes * MIN).toISOString(), lowestVolts, online });

describe("Low voltage alert", () => {
  it("tells the bell, the alert email and the Telegram alerts chat once when a gateway's meters stay low, and once when they are back", async () => {
    await withMetadata(async (metadata) => {
      new EnergyIqTelegramStore(metadata.db).setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      metadata.energyIq.targets.setTargets(PROJECT, { alertEmails: ["ops@example.test"] }, "manager");
      new EnergyIqLiveMeterStore(metadata.db).replaceGatewayLinks(PROJECT, BLOCK.map((meterPointId) => ({ meterPointId, gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" })), new Date(T0));
      const telegram = fakeTelegram();
      const send = vi.fn<(message: { to: string[]; subject: string; text: string }) => Promise<void>>(async () => undefined);
      const env = { ENERGYIQ_ALERT_EMAILS_ENABLED: "true" };
      const run = (at: number) => runVoltageAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(at), env, send, telegram, publicBaseUrl: PUBLIC });

      check(metadata, T0, { "panel-a-total": 230, "panel-a-lighting": 231, "panel-a-meter-03": [229, 230, 231], "panel-b-total": 232 });
      expect((await run(T0 + MIN)).opened).toEqual([]);
      check(metadata, T0 + 15 * MIN, { "panel-a-total": 204, "panel-a-lighting": 201.5, "panel-a-meter-03": [229, 199, 231], "panel-b-total": 232 });
      // One low reading may be a dip: not yet.
      expect((await run(T0 + 16 * MIN)).opened).toEqual([]);
      check(metadata, T0 + 30 * MIN, { "panel-a-total": 203, "panel-a-lighting": 198, "panel-a-meter-03": [229, 200, 231], "panel-b-total": 232 });
      const opened = await run(T0 + 31 * MIN);
      expect(opened.opened).toHaveLength(1);
      expect(opened.opened[0]).toMatchObject({ kind: "low_voltage", audience: "operators", payload: { lowestVolts: 198, gateway: "Gateway 264F board", since: new Date(T0 + 15 * MIN).toISOString(), ongoing: true } });

      expect(telegram.sent).toEqual([{ chatId: ALERTS, text: [
        "Tuya Office: voltage low on 3 meters behind Gateway 264F board",
        "Voltage low on 3 meters behind Gateway 264F board: lowest 198 V since 10:15 am.",
        `Open in EnergyX: ${PUBLIC}/energyiq/project-configuration?projectId=tuya-office&tab=availability`,
      ].join("\n\n") }]);
      expect(send).toHaveBeenCalledTimes(1);
      const email = send.mock.calls[0]![0];
      expect(email.to).toContain("ops@example.test");
      expect(email.subject).toBe("Tuya Office: voltage low on 3 meters behind Gateway 264F board");
      expect(email.text).toContain("lowest 199 V on phase B");
      expect(email.text).toContain("It has stayed below 207 V for 10 minutes or more (normal is about 230 V).");
      // Nothing about Tuya devices reaches the people reading it.
      expect(JSON.stringify([telegram.sent, send.mock.calls, opened.opened])).not.toContain("gatewaydev001");

      // The bell, for the people who run the site.
      const bell = readSiteAlerts({ metadataStore: metadata, projectId: PROJECT, userId: "reader", includeReports: true, includeSync: false, includeHardware: false, now: T0 + 32 * MIN });
      expect(bell.meterAlerts.map((alert) => [alert.kind, alert.status, alert.key === alert.readKey])).toEqual([["low_voltage", "open", true]]);
      expect(bell.meterAlerts[0]!.key).not.toContain(liveDeviceRef(PROJECT, "gatewaydev001"));

      // The next check: still low, nothing sent twice.
      check(metadata, T0 + 45 * MIN, { "panel-a-total": 205, "panel-a-lighting": 197, "panel-a-meter-03": [229, 200, 231], "panel-b-total": 232 });
      expect(await run(T0 + 46 * MIN)).toMatchObject({ opened: [], resolved: [] });
      expect(new MeterAlertStore(metadata.db).list(PROJECT, { kind: "low_voltage" })[0]!.payload.lowestVolts).toBe(197);
      expect(telegram.sent).toHaveLength(1);

      // Two back, one still between the levels: not over yet.
      check(metadata, T0 + 60 * MIN, { "panel-a-total": 228, "panel-a-lighting": 212, "panel-a-meter-03": [229, 226, 231], "panel-b-total": 232 });
      expect((await run(T0 + 61 * MIN)).resolved).toEqual([]);
      check(metadata, T0 + 75 * MIN, { "panel-a-total": 229, "panel-a-lighting": 225, "panel-a-meter-03": [229, 227, 231], "panel-b-total": 232 });
      const back = await run(T0 + 76 * MIN);
      expect(back.resolved).toHaveLength(1);
      expect(telegram.sent[1]!.text).toBe([
        "Tuya Office: voltage back to normal on 3 meters behind Gateway 264F board",
        "Voltage on 3 meters behind Gateway 264F board was low from 10:15 am to 11:15 am (lowest 197 V) and is back to 216 V or more.",
        `Open in EnergyX: ${PUBLIC}/energyiq/project-configuration?projectId=tuya-office&tab=availability`,
      ].join("\n\n"));
      expect(send).toHaveBeenCalledTimes(2);
      const after = readSiteAlerts({ metadataStore: metadata, projectId: PROJECT, userId: "reader", includeReports: true, includeSync: false, includeHardware: false, now: T0 + 77 * MIN });
      expect(after.meterAlerts.map((alert) => [alert.status, alert.readKey.endsWith(":back")])).toEqual([["resolved", true]]);
      // Hardware-only readers do not see it.
      expect(readSiteAlerts({ metadataStore: metadata, projectId: PROJECT, userId: "tech", includeReports: false, includeSync: false, includeHardware: true, now: T0 + 77 * MIN }).meterAlerts).toEqual([]);
    });
  });

  it("names a single meter and its phase, and never judges a meter offline or giving no voltage", async () => {
    await withMetadata(async (metadata) => {
      new EnergyIqTelegramStore(metadata.db).setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      const telegram = fakeTelegram();
      const name = livePublishedMeters(metadata, PROJECT).names.get("panel-b-total")!;
      const run = (at: number) => runVoltageAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(at), env: {}, telegram });
      check(metadata, T0, { "panel-b-total": [231, 205, 230], "panel-a-total": 200 });
      check(metadata, T0 + 15 * MIN, { "panel-b-total": [231, 204, 230], "panel-a-total": "offline" });
      check(metadata, T0 + 30 * MIN, { "panel-b-total": [231, 206, 0], "panel-a-total": 199 });
      await run(T0 + 31 * MIN);
      // The meter that went offline in between is not low "for 30 minutes": its spell starts again.
      expect(telegram.sent.map((message) => message.text.split("\n\n").slice(0, 2))).toEqual([[
        `Tuya Office: voltage low on ${name}`,
        `Voltage low on ${name}: lowest 204 V on phase B since 10:00 am.`,
      ]]);
    });
  });

  it("groups meters by gateway, or by time when the gateway is not known, and adds a meter that goes low later to its open alert", async () => {
    await withMetadata(async (metadata) => {
      const store = new MeterAlertStore(metadata.db);
      const meters = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, name: `Meter ${id.toUpperCase()}` }));
      const gateways = new Map([
        ["a", { key: "g1", name: "Gateway 264F board" }], ["b", { key: "g1", name: "Gateway 264F board" }], ["f", { key: "g1", name: "Gateway 264F board" }],
        ["c", { key: "g2", name: "Plant gateway" }],
      ]);
      const settings = { enabled: true, lowVolts: 207, clearVolts: 216, minutes: 10 };
      const low = (ids: string[], from: number, to: number) => new Map(ids.map((id) => [id, [from, to].map((minutes) => sample(id, minutes, 200))]));
      const first = evaluateVoltageAlerts({ store, projectId: PROJECT, timezone: "Asia/Singapore", meters, gateways, settings, samples: low(["a", "b", "c", "d", "e"], 0, 15), now: new Date(T0 + 16 * MIN) });
      expect(first.opened.map((alert) => [(alert.payload.meters as Array<{ id: string }>).map((meter) => meter.id), alert.payload.gateway ?? null])).toEqual([
        [["a", "b"], "Gateway 264F board"],
        [["c"], "Plant gateway"],
        [["d", "e"], null],
      ]);
      // Meter F, behind the first gateway, goes low later: it joins that alert, no new one.
      const later = new Map([...low(["a", "b", "c", "d", "e"], 15, 30), ...low(["f"], 15, 30)]);
      expect(evaluateVoltageAlerts({ store, projectId: PROJECT, timezone: "Asia/Singapore", meters, gateways, settings, samples: later, now: new Date(T0 + 31 * MIN) })).toEqual({ opened: [], resolved: [] });
      const g1 = store.list(PROJECT, { status: "open", kind: "low_voltage" }).find((alert) => alert.payload.gateway === "Gateway 264F board")!;
      expect((g1.payload.meters as Array<{ id: string }>).map((meter) => meter.id)).toEqual(["a", "b", "f"]);

      // No voltage from D and E for six hours: let go quietly, never "back to normal".
      const quiet = evaluateVoltageAlerts({ store, projectId: PROJECT, timezone: "Asia/Singapore", meters, gateways, settings, samples: new Map([...low(["a", "b", "c", "f"], 360, 375)]), now: new Date(T0 + 376 * MIN) });
      expect(quiet.resolved.map((alert) => [(alert.payload.meters as Array<{ id: string }>).map((meter) => meter.id), alert.payload.cleared ?? false, alert.payload.back ?? null])).toEqual([[["d", "e"], true, null]]);

      // Switched off: open alerts close quietly.
      const off = evaluateVoltageAlerts({ store, projectId: PROJECT, timezone: "Asia/Singapore", meters, gateways, settings: { ...settings, enabled: false }, samples: new Map(), now: new Date(T0 + 400 * MIN) });
      expect(off.resolved).toHaveLength(2);
      expect(off.resolved.every((alert) => alert.payload.cleared === true && alert.payload.back === undefined)).toBe(true);
    });
  });

  it("is on unless switched off for every site", () => {
    expect(voltageAlertsEnabled({})).toBe(true);
    expect(voltageAlertsEnabled({ ENERGYIQ_VOLTAGE_ALERTS_ENABLED: "false" })).toBe(false);
    expect(voltageAlertsEnabled({ ENERGYIQ_METER_ALERTS_ENABLED: "false" })).toBe(false);
  });
});

describe("Low voltage alert: settings through the API", () => {
  const call = async (metadata: ReturnType<typeof createMetadataStore>, userId: string, method: string, segments: string[], body?: unknown) => {
    const stream = new PassThrough() as PassThrough & IncomingMessage;
    stream.method = method;
    stream.url = `/api/v1/energy/${segments.join("/")}`;
    stream.headers = body === undefined ? {} : { "content-type": "application/json" };
    stream.end(body === undefined ? undefined : JSON.stringify(body));
    const response = await handleEnergyApiRequest(stream, segments, { metadataStore: metadata, userId, workspaceId: WORKSPACE } as unknown as Required<ConfigApiContext>);
    return response as { status: number; body: { data?: Record<string, unknown>; error?: { message: string } } };
  };

  it("lets the people who change the site's other alerts change the levels, and refuses levels that make no sense", async () => {
    await withMetadata(async (metadata) => {
      for (const id of ["admin", "viewer"]) metadata.users.createPasswordUser({ id, email: `${id}@example.test` });
      metadata.energyIq.upsertUserRole({ user_id: "admin", role: "admin" });
      metadata.workspaceMemberships.upsert({ workspace_id: WORKSPACE, user_id: "viewer", role: "member" });
      const path = ["projects", PROJECT, "meter-alerts", "settings"];
      expect((await call(metadata, "viewer", "GET", path)).body.data).toMatchObject({
        voltageAlerts: { enabled: true, lowVolts: 207, clearVolts: 216, minutes: 10 },
        voltageAlertLimits: { minVolts: 150, maxVolts: 250, minMinutes: 5, maxMinutes: 180 },
        canEditPattern: false,
      });
      expect((await call(metadata, "viewer", "PUT", path, { voltageAlerts: { lowVolts: 200 } })).status).toBe(403);
      expect((await call(metadata, "admin", "PUT", path, { voltageAlerts: { lowVolts: 200, minutes: 20 } })).body.data).toMatchObject({
        voltageAlerts: { enabled: true, lowVolts: 200, clearVolts: 216, minutes: 20 }, patternAlerts: true,
      });
      expect(await call(metadata, "admin", "PUT", path, { voltageAlerts: { lowVolts: 220 } })).toMatchObject({ status: 400, body: { error: { message: "ENERGYIQ_VOLTAGE_ALERT_SETTINGS_INVALID" } } });
      expect(await call(metadata, "admin", "PUT", path, { voltageAlerts: "off" })).toMatchObject({ status: 400 });
      expect((await call(metadata, "admin", "PUT", path, { voltageAlerts: { enabled: false } })).body.data).toMatchObject({ voltageAlerts: { enabled: false, lowVolts: 200 } });
    });
  });
});
