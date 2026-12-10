import { createMetadataStore, EnergyIqLiveMeterStore, EnergyIqTelegramStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConfigApiContext } from "../routes/types.js";
import { handleEnergyApiRequest } from "./energy-api.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import { recordLiveReadings } from "./energy-live-readings.js";
import { recordDeviceStatus } from "./energy-live-status.js";
import type { HourCell, MeterAlertInputMeter } from "./energy-meter-alert-rules.js";
import type { MeterAlertRecord } from "./energy-meter-alert-store.js";
import { meterAlertTelegrams, runMeterAlerts, type MeterAlertReadings } from "./energy-meter-alerts.js";
import { runLiveTelegramAlerts } from "./energy-telegram-alerts.js";
import { createTelegramDelivery, TelegramSendError, type TelegramDelivery } from "./energy-telegram-delivery.js";
import { TUYA_OFFICE_PROJECT_ID as PROJECT, TUYA_OFFICE_WORKSPACE_ID as WORKSPACE } from "./tuya-office-project.js";

/** Not a real token: tests never reach Telegram. */
const FAKE_TOKEN = "123456:TEST-ONLY-NOT-A-REAL-TOKEN";
const TZ = "Asia/Singapore";
const sg = (local: string) => Date.parse(`${local}:00+08:00`);
const isoAt = (local: string) => new Date(sg(local)).toISOString();
const MIN = 60_000;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const withMetadata = async (run: (metadata: ReturnType<typeof createMetadataStore>, telegramStore: EnergyIqTelegramStore) => void | Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "energy-telegram-alerts-"));
  const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  try {
    ensureEnergyIqBootstrap(metadata);
    await run(metadata, new EnergyIqTelegramStore(metadata.db));
  } finally {
    metadata.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

/** A Telegram that records what it was asked to send; `fail` makes the next sends throw. */
const fakeTelegram = () => {
  const sent: Array<{ chatId: string; text: string }> = [];
  let failure: TelegramSendError | undefined;
  const telegram: TelegramDelivery & { sent: typeof sent; fail(error?: TelegramSendError): void } = {
    enabled: true,
    sent,
    fail(error) { failure = error; },
    async send(chatId, text) {
      if (failure) throw failure;
      sent.push({ chatId, text });
    },
  };
  return telegram;
};

function hours(from: string, to: string, make: (date: string, hour: number, at: number) => HourCell | null): HourCell[] {
  const cells: HourCell[] = [];
  for (let at = sg(`${from}:00`); at < sg(`${to}:00`); at += 3_600_000) {
    const local = new Date(at + 8 * 3_600_000).toISOString();
    const cell = make(local.slice(0, 10), Number(local.slice(11, 13)), at);
    if (cell) cells.push(cell);
  }
  return cells;
}

/**
 * Hourly readings up to `through` for a block's meters behind one gateway, and a pump room meter on its own. The
 * block's meters go quiet at `blockQuiet` (and come back at `blockBack`); the pump room at `pumpQuiet`; the lift must
 * never use power, and uses some at 23:00 on 17 Nov when `liftUsed`.
 */
function site(input: { through: string; blockQuiet?: string; blockBack?: string; pumpQuiet?: string; block?: string[]; liftUsed?: boolean }): MeterAlertReadings {
  const block = input.block ?? ["Level 1", "Level 2", "Level 3"];
  const quietCells = (quietAt?: string, backAt?: string) => hours("2026-10-25T00", input.through, (date, hour, at) => {
    const quiet = quietAt ? sg(quietAt) : Infinity;
    const back = backAt ? sg(backAt) : Infinity;
    if (at + 3_600_000 <= quiet || at >= back) return [date, hour, 0.2, 60, 0, 0];
    if (at < quiet) return [date, hour, 0.1, (quiet - at) / 60_000, 1, 0.02];
    return back === Infinity ? null : [date, hour, null, 0, 1, 0.2];
  });
  const end = sg(`${input.through}:00`);
  const last = (quietAt?: string, backAt?: string) => new Date(quietAt && (!backAt || sg(backAt) > end) ? sg(quietAt) : end).toISOString();
  const meters: MeterAlertInputMeter[] = [
    ...block.map((name) => ({ id: name, name, location: "Block 264F", locationId: "block-264f", lastReadingAt: last(input.blockQuiet, input.blockBack) })),
    { id: "pump", name: "Pump room", location: "Plant", locationId: "plant", lastReadingAt: last(input.pumpQuiet) },
    { id: "lift", name: "Spare lift", location: "Plant", locationId: "plant", neverUsed: true, lastReadingAt: new Date(end).toISOString() },
  ];
  return {
    timezone: TZ,
    meters,
    referenceMs: end,
    hoursMeaning: "opening",
    cells: new Map<string, HourCell[]>([
      ...block.map((name) => [name, quietCells(input.blockQuiet, input.blockBack)] as const),
      ["pump", quietCells(input.pumpQuiet)],
      ["lift", hours("2026-10-25T00", input.through, (date, hour) => [date, hour, input.liftUsed && date === "2026-11-17" && hour === 23 ? 0.4 : 0, 60, 0, 0])],
    ]),
  };
}

describe("Telegram delivery", () => {
  it("is off without a bot token, and never calls Telegram then", async () => {
    const fetchMock = vi.fn();
    const telegram = createTelegramDelivery({}, { fetch: fetchMock as unknown as typeof fetch });
    expect(telegram.enabled).toBe(false);
    await expect(telegram.send("-100123", "hello")).rejects.toMatchObject({ reason: "not-configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts the chat ID and text to the Bot API's sendMessage, marked on staging", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
    await createTelegramDelivery({ TELEGRAM_BOT_TOKEN: FAKE_TOKEN, ENERGYX_ENVIRONMENT: "staging" }, { fetch: fetchMock as unknown as typeof fetch }).send("-1001234567890", "SKTC: over budget");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: "-1001234567890", text: "[Staging] SKTC: over budget" });
  });

  it("explains what went wrong without ever repeating the token", async () => {
    const reply = (status: number, body: Record<string, unknown>) => createTelegramDelivery({ TELEGRAM_BOT_TOKEN: FAKE_TOKEN }, {
      fetch: (async () => new Response(JSON.stringify({ ok: false, ...body }), { status })) as unknown as typeof fetch,
    }).send("-100123", "hello").then(() => null, (error: unknown) => error as TelegramSendError);
    const cases = await Promise.all([
      reply(400, { description: "Bad Request: chat not found" }),
      reply(403, { description: "Forbidden: bot was kicked from the group chat" }),
      reply(401, { description: `Unauthorized ${FAKE_TOKEN}` }),
      reply(429, { description: "Too Many Requests: retry after 5" }),
      reply(400, { description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1009876543210 } }),
      reply(500, { description: "Internal Server Error" }),
    ]);
    expect(cases.map((error) => error?.reason)).toEqual(["chat-not-found", "bot-not-in-chat", "token-rejected", "rate-limited", "chat-upgraded", "failed"]);
    expect(cases[4]?.newChatId).toBe("-1009876543210");
    for (const error of cases) expect(error?.message).not.toContain(FAKE_TOKEN);
    expect(cases[2]?.message).toContain("***");
  });

  it("gives up on a request that takes too long, and on one that cannot reach Telegram", async () => {
    const hanging = (async (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error(`aborted ${String(_url)}`)));
    })) as unknown as typeof fetch;
    await expect(createTelegramDelivery({ TELEGRAM_BOT_TOKEN: FAKE_TOKEN }, { fetch: hanging, timeoutMs: 20 }).send("-100123", "hello"))
      .rejects.toMatchObject({ reason: "unreachable", message: "ENERGYIQ_TELEGRAM_TIMEOUT" });
    const offline = (async () => { throw new Error(`getaddrinfo ENOTFOUND https://api.telegram.org/bot${FAKE_TOKEN}`); }) as unknown as typeof fetch;
    const error = await createTelegramDelivery({ TELEGRAM_BOT_TOKEN: FAKE_TOKEN }, { fetch: offline }).send("-100123", "hello").catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ reason: "unreachable", message: "ENERGYIQ_TELEGRAM_UNREACHABLE" });
    expect(error!.message).not.toContain(FAKE_TOKEN);
  });
});

describe("Telegram: meter alerts", () => {
  const ALERTS = "-1001111111111";
  const OPERATIONS = "-1002222222222";
  const PUBLIC = "https://energyx.example.test";

  it("tells the operations chat once that a gateway's meters stopped, and that they are sending again", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS, operationsChatId: OPERATIONS }, "manager");
      const telegram = fakeTelegram();
      const read = async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30" });
      const now = new Date(sg("2026-11-18T03:00"));
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now, env: {}, telegram, read, publicBaseUrl: PUBLIC });
      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0]!.chatId).toBe(OPERATIONS);
      expect(telegram.sent[0]!.text).toBe([
        "Tuya Office: 3 meters stopped sending readings at about the same time",
        "They have sent nothing since about 17 Nov, 10:30 am, within an hour of each other. It looks like the gateway they share, or its power or internet connection, is down. Please send someone to check on site.",
        "- Level 1\n- Level 2\n- Level 3",
        `Open in EnergyX: ${PUBLIC}/energyiq/project-configuration?projectId=tuya-office&tab=availability`,
      ].join("\n\n"));

      // The same readings again, and the next hour's check: nothing is sent twice.
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T04:00")), env: {}, telegram, read, force: true });
      expect(telegram.sent).toHaveLength(1);

      const later = new Date(sg("2026-11-19T03:00"));
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: later, env: {}, telegram, read: async () => site({ through: "2026-11-19T02", blockQuiet: "2026-11-17T10:30", blockBack: "2026-11-18T08:00" }), force: true });
      expect(telegram.sent).toHaveLength(2);
      expect(telegram.sent[1]!.chatId).toBe(OPERATIONS);
      expect(telegram.sent[1]!.text).toContain("Tuya Office: 3 meters are sending readings again");
      expect(telegram.sent[1]!.text).toContain("No readings from 17 Nov, 10:30 am to 18 Nov, 8:00 am. Nothing more to do unless it happens again.");
    });
  });

  it("names the gateway the stopped meters are behind when Tuya says which, and keeps meters on another gateway apart", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { operationsChatId: OPERATIONS }, "manager");
      new EnergyIqLiveMeterStore(metadata.db).replaceGatewayLinks(PROJECT, [
        { meterPointId: "Level 1", gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" },
        { meterPointId: "Level 2", gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" },
        { meterPointId: "Level 3", gatewayDeviceId: "gatewaydev002", gatewayName: "Plant gateway" },
        { meterPointId: "pump", gatewayDeviceId: "gatewaydev002", gatewayName: "Plant gateway" },
      ], new Date(sg("2026-11-17T09:00")));
      const telegram = fakeTelegram();
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read: async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30" }), publicBaseUrl: PUBLIC });
      expect(telegram.sent.map((message) => message.text.split("\n\n").slice(0, 2))).toEqual([
        [
          "Tuya Office: 2 meters behind Gateway 264F board stopped sending readings",
          "They have sent nothing since about 17 Nov, 10:30 am. Every meter behind Gateway 264F board has stopped, so the gateway, or its power or internet connection, is most likely down. Please send someone to check on site.",
        ],
        [
          "Tuya Office: Level 3 has stopped sending readings (behind Plant gateway)",
          "Nothing received since 17 Nov, 10:30 am. Other meters behind Plant gateway are still sending, so the gateway looks fine. Please check this meter's power (its breaker) and that it is within range of the gateway.",
        ],
      ]);
      expect(JSON.stringify(telegram.sent)).not.toContain("gatewaydev");
    });
  });

  it("says the whole site is down when every meter stopped together, and a lone meter is its own message", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      const telegram = fakeTelegram();
      const read = async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30", pumpQuiet: "2026-11-17T10:45" });
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read });
      // No operations chat: the alerts chat gets it.
      expect(telegram.sent.map((message) => message.chatId)).toEqual([ALERTS]);
      expect(telegram.sent[0]!.text).toContain("Tuya Office: all 4 meters stopped sending readings");
      expect(telegram.sent[0]!.text).toContain("Every meter at the site has sent nothing since about 17 Nov, 10:30 am. It looks like the gateway, or its power or internet connection, is down. Please send someone to check on site.");
    });
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { operationsChatId: OPERATIONS }, "manager");
      const telegram = fakeTelegram();
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read: async () => site({ through: "2026-11-18T02", pumpQuiet: "2026-11-17T10:45" }) });
      expect(telegram.sent).toEqual([{ chatId: OPERATIONS, text: expect.stringContaining("Tuya Office: Pump room has stopped sending readings\n\nNothing received since 17 Nov, 10:45 am. Please check that it still has power, and that its gateway or Wi-Fi is online.") }]);
    });
  });

  it("sends the site's other meter alerts to the alerts chat only, shortened from their email", async () => {
    // A site's first check records its history without sending it; the lift's use is found at the check after.
    const checkTwice = async (metadata: ReturnType<typeof createMetadataStore>, telegram: TelegramDelivery) => {
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-17T22:00")), env: {}, telegram, read: async () => site({ through: "2026-11-17T21" }) });
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read: async () => site({ through: "2026-11-18T02", liftUsed: true }), publicBaseUrl: PUBLIC });
    };
    await withMetadata(async (metadata, chats) => {
      const telegram = fakeTelegram();
      // Only an operations chat: use alerts have nowhere to go.
      chats.setChats(PROJECT, { operationsChatId: OPERATIONS }, "manager");
      await checkTwice(metadata, telegram);
      expect(telegram.sent).toEqual([]);
      expect(chats.list(PROJECT)).toEqual([]);
    });
    await withMetadata(async (metadata, chats) => {
      const telegram = fakeTelegram();
      chats.setChats(PROJECT, { alertsChatId: ALERTS, operationsChatId: OPERATIONS }, "manager");
      await checkTwice(metadata, telegram);
      expect(telegram.sent).toEqual([{
        chatId: ALERTS,
        text: [
          "Tuya Office: Spare lift used power — it should never use power",
          "Spare lift used 0.40 kWh at 17 Nov, 11:00 pm — it should never use power.",
          `Open in EnergyX: ${PUBLIC}/energyiq/analysis?projectId=tuya-office`,
        ].join("\n\n"),
      }]);
    });
  });

  it("writes nothing without a chat, and sends nothing without the bot token", async () => {
    await withMetadata(async (metadata, chats) => {
      const telegram = fakeTelegram();
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read: async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30" }) });
      expect(chats.list(PROJECT)).toEqual([]);
      expect(telegram.sent).toEqual([]);
    });
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      const run = await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram: createTelegramDelivery({}), read: async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30" }) });
      expect(run.checked).toBe(true);
      expect(chats.list(PROJECT)).toEqual([]);
    });
  });

  it("keeps a message Telegram could not take and sends it at the next check, never failing the check", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      const telegram = fakeTelegram();
      telegram.fail(new TelegramSendError("unreachable", "ENERGYIQ_TELEGRAM_TIMEOUT"));
      const read = async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30" });
      const first = await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read });
      expect(first).toMatchObject({ checked: true });
      expect(first.opened.length).toBeGreaterThan(0);
      expect(chats.list(PROJECT)).toMatchObject([{ role: "operations", attempts: 1, lastError: "ENERGYIQ_TELEGRAM_TIMEOUT" }]);
      telegram.fail(undefined);
      // The next hourly check has no new readings, and still sends what is waiting.
      const second = await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T04:00")), env: {}, telegram, read });
      expect(second.checked).toBe(false);
      expect(telegram.sent.map((message) => message.chatId)).toEqual([ALERTS]);
      expect(chats.list(PROJECT)[0]).toMatchObject({ attempts: 2, sentAt: new Date(sg("2026-11-18T04:00")).toISOString() });
    });
  });

  it("moves a chat to its new ID when Telegram says the group was upgraded", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: "-4001234", operationsChatId: "-4001234" }, "manager");
      const sent: Array<{ chatId: string; text: string }> = [];
      const telegram: TelegramDelivery = {
        enabled: true,
        async send(chatId, text) {
          if (chatId === "-4001234") throw new TelegramSendError("chat-upgraded", "ENERGYIQ_TELEGRAM_SEND_FAILED:400", "-1004001234");
          sent.push({ chatId, text });
        },
      };
      await runMeterAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(sg("2026-11-18T03:00")), env: {}, telegram, read: async () => site({ through: "2026-11-18T02", blockQuiet: "2026-11-17T10:30" }) });
      expect(sent.map((message) => message.chatId)).toEqual(["-1004001234"]);
      expect(chats.getChats(PROJECT)).toMatchObject({ alertsChatId: "-1004001234", operationsChatId: "-1004001234" });
    });
  });

  it("notes when an unusual hour was seen from the live readings, and leaves out what is only counted in a summary", () => {
    const record = (key: string, payload: Record<string, unknown>): MeterAlertRecord => ({
      projectId: PROJECT, key, kind: "usage_pattern", audience: "operators", subject: "pump", status: "open", payload, openedAt: isoAt("2026-11-18T15:05"), updatedAt: isoAt("2026-11-18T15:05"),
    });
    const live = record("usage-pattern:a:20261118T1400", { meterId: "pump", meterName: "Pump room", direction: "high", start: isoAt("2026-11-18T14:00"), end: isoAt("2026-11-18T15:00"), hours: 1, at: isoAt("2026-11-18T14:00"), kwh: 6.2, usualKwh: 2.1, ongoing: false, live: true });
    const counted = record("usage-pattern:b:20261118T1400", { ...live.payload, meterName: "Chiller", suppressed: true });
    const messages = meterAlertTelegrams({ changes: { opened: [live, counted], resolved: [] }, site: "SKTC", timezone: TZ, projectId: PROJECT });
    expect(messages).toEqual([{
      key: "meter:usage-pattern:a:20261118T1400",
      role: "alerts",
      text: "SKTC: unusual use on Pump room, 2–3 pm\n\nPump room used 6.2 kW 2–3 pm on Wed, 18 Nov, usually about 2.1 kW.\n\nSeen from the live readings within the hour; the next daily update checks it again.",
    }]);
  });
});

describe("Telegram: the live check", () => {
  const ALERTS = "-1003333333333";
  const OPERATIONS = "-1004444444444";
  // 10:00 Singapore time.
  const T0 = Date.parse("2026-10-02T02:00:00.000Z");
  const BLOCK = ["panel-a-total", "panel-a-lighting", "panel-a-meter-03"];

  it("tells the operations chat within the hour when a gateway's meters go offline, once, and when they are back online", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS, operationsChatId: OPERATIONS }, "manager");
      const telegram = fakeTelegram();
      const status = (at: number, blockOnline: boolean) => recordDeviceStatus({
        db: metadata.db, projectId: PROJECT, checkedAt: at,
        statuses: [...BLOCK.map((meterPointId) => ({ meterPointId, online: blockOnline })), { meterPointId: "panel-b-total", online: true }],
      });
      const run = (at: number) => runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(at), telegram, publicBaseUrl: "https://energyx.example.test" });
      status(T0, true);
      status(T0 + 15 * MIN, false);
      await run(T0 + 16 * MIN);
      // Offline for a quarter of an hour is not news yet.
      expect(telegram.sent).toEqual([]);
      status(T0 + 30 * MIN, false);
      status(T0 + 45 * MIN, false);
      expect(await run(T0 + 46 * MIN)).toMatchObject({ queued: 1, sent: 1 });
      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0]!.chatId).toBe(OPERATIONS);
      expect(telegram.sent[0]!.text).toMatch(/^Tuya Office: 3 meters went offline at about the same time\n\nThey have been offline since about 2 Oct, 10:15 am, within an hour of each other\. It looks like the gateway they share, or its power or internet connection, is down\. Please send someone to check on site\./u);
      await run(T0 + 47 * MIN);
      status(T0 + 60 * MIN, false);
      await run(T0 + 61 * MIN);
      expect(telegram.sent).toHaveLength(1);
      status(T0 + 75 * MIN, true);
      await run(T0 + 76 * MIN);
      expect(telegram.sent).toHaveLength(2);
      expect(telegram.sent[1]!.chatId).toBe(OPERATIONS);
      expect(telegram.sent[1]!.text).toContain("Tuya Office: 3 meters are back online\n\nOffline from 2 Oct, 10:15 am to 2 Oct, 11:16 am. Nothing more to do unless it happens again.");
      await run(T0 + 91 * MIN);
      expect(telegram.sent).toHaveLength(2);
      expect(chats.listLiveOffline(PROJECT)).toEqual([]);
    });
  });

  it("names the gateway within the hour, and says it looks down only when none of the meters behind it is online", async () => {
    const links = (metadata: ReturnType<typeof createMetadataStore>, withMainMeter: boolean) => new EnergyIqLiveMeterStore(metadata.db).replaceGatewayLinks(PROJECT, [
      ...BLOCK.map((meterPointId) => ({ meterPointId, gatewayDeviceId: "gatewaydev001", gatewayName: "Gateway 264F board" })),
      { meterPointId: "panel-b-total", gatewayDeviceId: withMainMeter ? "gatewaydev001" : "gatewaydev002", gatewayName: withMainMeter ? "Gateway 264F board" : "Plant gateway" },
    ], new Date(T0));
    const status = (metadata: ReturnType<typeof createMetadataStore>, at: number, blockOnline: boolean) => recordDeviceStatus({
      db: metadata.db, projectId: PROJECT, checkedAt: at,
      statuses: [...BLOCK.map((meterPointId) => ({ meterPointId, online: blockOnline })), { meterPointId: "panel-b-total", online: true }],
    });
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { operationsChatId: OPERATIONS }, "manager");
      links(metadata, false);
      const telegram = fakeTelegram();
      for (const [at, online] of [[T0, true], [T0 + 15 * MIN, false], [T0 + 30 * MIN, false], [T0 + 45 * MIN, false]] as const) status(metadata, at, online);
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 46 * MIN), telegram });
      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0]!.text).toMatch(/^Tuya Office: 3 meters behind Gateway 264F board went offline\n\nThey have been offline since about 2 Oct, 10:15 am\. Every meter behind Gateway 264F board has stopped, so the gateway, or its power or internet connection, is most likely down\. Please send someone to check on site\./u);
      status(metadata, T0 + 60 * MIN, true);
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 61 * MIN), telegram });
      expect(telegram.sent[1]!.text).toContain("Tuya Office: 3 meters behind Gateway 264F board are back online");
    });
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { operationsChatId: OPERATIONS }, "manager");
      // The main meter behind the same gateway is still online: the gateway is fine.
      links(metadata, true);
      const telegram = fakeTelegram();
      for (const [at, online] of [[T0, true], [T0 + 15 * MIN, false], [T0 + 30 * MIN, false], [T0 + 45 * MIN, false]] as const) status(metadata, at, online);
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 46 * MIN), telegram });
      expect(telegram.sent[0]!.text).toMatch(/^Tuya Office: 3 meters behind Gateway 264F board went offline at about the same time\n\nThey have been offline since about 2 Oct, 10:15 am\. Other meters behind Gateway 264F board are still online, so the gateway looks fine\. Please check these meters' power \(their breaker\) and that they are within range of the gateway\./u);
    });
  });

  it("says the whole site is offline when no meter is online, and says nothing about meters it has no recent word on", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      const telegram = fakeTelegram();
      for (const at of [T0, T0 + 15 * MIN, T0 + 30 * MIN]) recordDeviceStatus({ db: metadata.db, projectId: PROJECT, checkedAt: at, statuses: BLOCK.map((meterPointId) => ({ meterPointId, online: at === T0 })) });
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 46 * MIN), telegram });
      expect(telegram.sent).toEqual([{ chatId: ALERTS, text: expect.stringContaining("Tuya Office: all 3 meters went offline\n\nEvery meter at the site has been offline since about 2 Oct, 10:15 am.") }]);
      // The live check stops (no statuses for hours): no "back online" from silence.
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 5 * 60 * MIN), telegram });
      expect(telegram.sent).toHaveLength(1);
      expect(chats.listLiveOffline(PROJECT)).toHaveLength(3);
    });
  });

  it("warns the alerts chat once a day when demand right now passes the site's warning level", async () => {
    await withMetadata(async (metadata, chats) => {
      chats.setChats(PROJECT, { alertsChatId: ALERTS, operationsChatId: OPERATIONS }, "manager");
      metadata.energyIq.targets.setTargets(PROJECT, { peak: { enabled: true, limitKw: 10, warnPct: 90 } }, "manager");
      const official = ["panel-a-total", "panel-b-total", "panel-a-lighting", "panel-b-lighting", "panel-c-meter-01", "panel-c-meter-02", "panel-c-meter-03"];
      const record = (at: number, energy: (index: number) => number) => recordLiveReadings({ db: metadata.db, projectId: PROJECT, timezone: TZ, readAt: at, readings: official.map((meterPointId, index) => ({ meterPointId, energyKwh: energy(index) })) });
      record(T0, (index) => 100 + index);
      // Every meter used 0.5 kWh in 15 minutes: 2 kW each, 14 kW for the site, over its 10 kW limit.
      record(T0 + 15 * MIN, (index) => 100.5 + index);
      const telegram = fakeTelegram();
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 16 * MIN), telegram });
      record(T0 + 30 * MIN, (index) => 101 + index);
      await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 31 * MIN), telegram });
      expect(telegram.sent).toEqual([{ chatId: ALERTS, text: expect.stringMatching(/^Tuya Office: demand is over its 10 kW limit right now\n\nAt 2 Oct, 10:15\sam, Tuya Office was drawing 14 kW, 140% of its 10 kW limit\.$/u) }]);
    });
  });

  it("does nothing without a chat or the bot token, and a failure never escapes", async () => {
    await withMetadata(async (metadata, chats) => {
      const telegram = fakeTelegram();
      for (const at of [T0, T0 + 15 * MIN, T0 + 30 * MIN]) recordDeviceStatus({ db: metadata.db, projectId: PROJECT, checkedAt: at, statuses: BLOCK.map((meterPointId) => ({ meterPointId, online: at === T0 })) });
      expect(await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 46 * MIN), telegram })).toEqual({ queued: 0, sent: 0, failures: 0 });
      expect(chats.listLiveOffline(PROJECT)).toEqual([]);
      chats.setChats(PROJECT, { alertsChatId: ALERTS }, "manager");
      expect(await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 46 * MIN), telegram: createTelegramDelivery({}) })).toEqual({ queued: 0, sent: 0, failures: 0 });
      expect(await runLiveTelegramAlerts({ metadataStore: metadata, projectId: "no-such-site", now: new Date(T0 + 46 * MIN), telegram })).toEqual({ queued: 0, sent: 0, failures: 0 });
      telegram.fail(new TelegramSendError("bot-not-in-chat", "ENERGYIQ_TELEGRAM_SEND_FAILED:403:Forbidden: bot was kicked from the group chat"));
      expect(await runLiveTelegramAlerts({ metadataStore: metadata, projectId: PROJECT, now: new Date(T0 + 46 * MIN), telegram })).toEqual({ queued: 1, sent: 0, failures: 1 });
    });
  });
});

describe("Telegram: settings and the test message", () => {
  const call = async (metadata: ReturnType<typeof createMetadataStore>, userId: string, method: string, segments: string[], body?: unknown) => {
    const stream = new PassThrough() as PassThrough & IncomingMessage;
    stream.method = method;
    stream.url = `/api/v1/energy/${segments.join("/")}`;
    stream.headers = body === undefined ? {} : { "content-type": "application/json" };
    stream.end(body === undefined ? undefined : JSON.stringify(body));
    const response = await handleEnergyApiRequest(stream, segments, { metadataStore: metadata, userId, workspaceId: WORKSPACE } as unknown as Required<ConfigApiContext>);
    return response as { status: number; body: { data?: Record<string, unknown>; error?: { message: string } } };
  };
  const addTeam = (metadata: ReturnType<typeof createMetadataStore>) => {
    for (const id of ["admin", "viewer"]) metadata.users.createPasswordUser({ id, email: `${id}@example.test` });
    metadata.energyIq.upsertUserRole({ user_id: "admin", role: "admin" });
    metadata.workspaceMemberships.upsert({ workspace_id: WORKSPACE, user_id: "viewer", role: "member" });
  };
  const path = ["projects", PROJECT, "telegram-alerts"];

  it("lets the people who change the site's alerts set the chats; others only see whether they are set", async () => {
    await withMetadata(async (metadata) => {
      addTeam(metadata);
      vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
      expect((await call(metadata, "admin", "GET", path)).body.data).toEqual({ projectId: PROJECT, enabled: false, canEdit: true, alertsChatSet: false, operationsChatSet: false });
      vi.stubEnv("TELEGRAM_BOT_TOKEN", FAKE_TOKEN);
      const saved = await call(metadata, "admin", "PUT", path, { alertsChatId: "-1001234567890", operationsChatId: "" });
      expect(saved.body.data).toEqual({ projectId: PROJECT, enabled: true, canEdit: true, alertsChatSet: true, operationsChatSet: false, alertsChatId: "-1001234567890" });
      expect((await call(metadata, "viewer", "GET", path)).body.data).toEqual({ projectId: PROJECT, enabled: true, canEdit: false, alertsChatSet: true, operationsChatSet: false });
      expect((await call(metadata, "viewer", "PUT", path, { alertsChatId: "-100999" })).status).toBe(403);
      expect(await call(metadata, "admin", "PUT", path, { alertsChatId: "the ops group" })).toMatchObject({ status: 400, body: { error: { message: "ENERGYIQ_TELEGRAM_CHAT_ID_INVALID" } } });
      expect(await call(metadata, "admin", "PUT", path, {})).toMatchObject({ status: 400, body: { error: { message: "ENERGYIQ_TELEGRAM_SETTINGS_INVALID" } } });
    });
  });

  it("sends a test message to the chat typed or saved, and says why one could not be sent", async () => {
    await withMetadata(async (metadata) => {
      addTeam(metadata);
      vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
      const test = [...path, "test"];
      // Without the bot token the page is told so, and Telegram is never called.
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { chat_id: string };
        return body.chat_id === "-100404"
          ? new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: chat not found" }), { status: 400 })
          : new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      expect((await call(metadata, "admin", "POST", test, { role: "alerts", chatId: "-100123" })).body.data).toEqual({ sent: false, reason: "not-configured" });
      expect(fetchMock).not.toHaveBeenCalled();

      vi.stubEnv("TELEGRAM_BOT_TOKEN", FAKE_TOKEN);
      expect((await call(metadata, "admin", "POST", test, { role: "operations", chatId: "-100123" })).body.data).toEqual({ sent: true });
      const sentBody = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { chat_id: string; text: string };
      expect(sentBody.chat_id).toBe("-100123");
      expect(sentBody.text).toContain("Tuya Office: test message from EnergyX");
      expect(sentBody.text).toContain("meters or their gateway stop sending readings or go offline");
      expect((await call(metadata, "admin", "POST", test, { role: "alerts", chatId: "-100404" })).body.data).toEqual({ sent: false, reason: "chat-not-found" });
      // Nothing typed and nothing saved: there is nothing to test.
      expect(await call(metadata, "admin", "POST", test, { role: "alerts" })).toMatchObject({ status: 400, body: { error: { message: "ENERGYIQ_TELEGRAM_CHAT_ID_REQUIRED" } } });
      // The saved operations chat falls back to the alerts chat.
      await call(metadata, "admin", "PUT", path, { alertsChatId: "-100777" });
      expect((await call(metadata, "admin", "POST", test, { role: "operations" })).body.data).toEqual({ sent: true });
      expect(JSON.parse(String((fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body))).toMatchObject({ chat_id: "-100777" });
      expect((await call(metadata, "viewer", "POST", test, { role: "alerts" })).status).toBe(403);
    });
  });
});
