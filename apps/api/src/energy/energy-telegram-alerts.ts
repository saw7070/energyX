/**
 * Telegram messages from the 15-minute live check, for sites with a live connection, so the people on the ground hear
 * within the hour rather than the next morning:
 *
 * - Meters Tuya reports offline for half an hour (the same rule as the offline alert email, energy-live-status.ts) go to
 *   the operations chat. Meters behind the same gateway (energy-meter-gateways.ts) that went offline within an hour of
 *   each other are one message naming the gateway, which says whether the gateway looks down (none of its meters
 *   online) or fine (some still are). For meters whose gateway is not known, those that went offline within an hour of
 *   each other are one message; two or more together most likely share a gateway that lost power or its internet
 *   connection, so it asks for someone to check on site. Once Tuya has them online again, one "back online" message.
 *   The meters already reported are remembered, so each outage is reported once.
 * - Demand at or above the site's warning level right now (the live peak demand alert) goes to the alerts chat, at most
 *   once a day for the warning and once for going over.
 *
 * Nothing here calls Tuya: it reads what the live check just stored. Nothing is tracked or sent without a bot token
 * (saved in Admin → Telegram bot, or the server setting TELEGRAM_BOT_TOKEN) and a chat for the site. The daily meter
 * alerts (meters quiet for 12 hours, from the published readings) send their own messages (energy-meter-alerts.ts).
 */
import { EnergyIqTelegramStore, type MetadataStore } from "@datafoundry/metadata";

import { loadPasswordAuthConfig } from "../auth/config.js";
import { logger } from "../observability/logger.js";
import { livePeakAlertEmail } from "./energy-alert-emails.js";
import { readLiveSiteReadings } from "./energy-live-readings.js";
import { readOnlineMeters } from "./energy-live-status.js";
import { shortId } from "./energy-meter-alerts.js";
import { readMeterGateways, type MeterGateway } from "./energy-meter-gateways.js";
import type { TelegramDelivery } from "./energy-telegram-delivery.js";
import {
  backTelegramText,
  clusterByTime,
  offlineTelegramText,
  openInEnergyX,
  queueTelegramMessages,
  sendTelegramMessages,
  splitByGateway,
  telegramText,
  type QuietMeter,
  type TelegramMessage,
} from "./energy-telegram-outbox.js";
import { createPlatformTelegramDelivery } from "./energy-telegram-token.js";

const log = logger.child({ component: "telegram-live-alert" });
/** A meter reported offline that has neither come back nor stayed offline (no live status for it since) is let go after this long. */
const FORGET_AFTER_MS = 7 * 24 * 3_600_000;

export type LiveTelegramRun = { queued: number; sent: number; failures: number };

/**
 * After one site's live check: what went offline, what is back, and demand right now, written to the outbox in one
 * transaction with what the offline watch remembers, then sent. Never throws.
 */
export async function runLiveTelegramAlerts(input: {
  metadataStore: MetadataStore; projectId: string; now: Date; telegram: TelegramDelivery; publicBaseUrl?: string;
}): Promise<LiveTelegramRun> {
  const none = { queued: 0, sent: 0, failures: 0 };
  if (!input.telegram.enabled) return none;
  try {
    const db = input.metadataStore.db;
    const store = new EnergyIqTelegramStore(db);
    const chats = store.getChats(input.projectId);
    if (!chats.alertsChatId && !chats.operationsChatId) return none;
    const project = input.metadataStore.energyIq.getProject(input.projectId);
    const timezone = project.timezone || "Asia/Singapore";
    const nowMs = input.now.getTime();
    const live = readLiveSiteReadings({ metadataStore: input.metadataStore, projectId: input.projectId, now: nowMs });
    const peak = livePeakAlertEmail({
      site: project.name, timezone, live: { ...(live.powerKw === undefined ? {} : { powerKw: live.powerKw }), ...(live.readAt ? { readAt: live.readAt } : {}) },
      peak: input.metadataStore.energyIq.targets.getTargets(input.projectId).peak,
      link: withBreak(openInEnergyX(input.publicBaseUrl, "/energyiq/key-points", { projectId: input.projectId })),
    });
    const queued = store.transaction(() => {
      const messages: TelegramMessage[] = [
        ...offlineWatch({
          store, projectId: input.projectId, site: project.name, timezone, live, online: readOnlineMeters({ db, projectId: input.projectId, now: nowMs }),
          gateways: readMeterGateways(db, input.projectId), now: input.now, publicBaseUrl: input.publicBaseUrl,
        }),
        ...(peak ? [{ key: `live:${peak.key}`, role: "alerts" as const, text: telegramText(peak) }] : []),
      ];
      return queueTelegramMessages({ db, projectId: input.projectId, messages, now: input.now });
    });
    // Also sends what an earlier check could not, so a message that failed is tried again within the quarter-hour.
    const sent = await sendTelegramMessages({ db, projectId: input.projectId, telegram: input.telegram, now: input.now });
    return { queued, sent: sent.sent.length, failures: sent.failures };
  } catch (error) {
    log.warn("failed", { project_id: input.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    return none;
  }
}

/**
 * Compares the meters offline now with those already reported: new outages (or a meter offline again from a new time)
 * become offline messages, and reported meters Tuya has online again become "back online" messages. Remembers the
 * change. Without an operations chat (nor an alerts chat to fall back on) nothing is watched.
 */
function offlineWatch(input: {
  store: EnergyIqTelegramStore; projectId: string; site: string; timezone: string; live: ReturnType<typeof readLiveSiteReadings>;
  online: ReadonlySet<string>; gateways: ReadonlyMap<string, MeterGateway>; now: Date; publicBaseUrl?: string | undefined;
}): TelegramMessage[] {
  const { store, projectId, site, timezone, live, online, gateways } = input;
  if (!store.chatFor(projectId, "operations")) return [];
  const link = openInEnergyX(input.publicBaseUrl, "/energyiq/project-configuration", { projectId, tab: "availability" });
  const known = new Map(store.listLiveOffline(projectId).map((record) => [record.meterPointId, record]));
  const current = new Set(live.offline.map((meter) => meter.meterPointId));
  const fresh = live.offline.filter((meter) => known.get(meter.meterPointId)?.offlineSince !== meter.since);
  const back = [...known.values()].filter((record) => !current.has(record.meterPointId) && online.has(record.meterPointId));
  // Neither offline nor online: the live check has no recent word on it (stopped, or the meter left the site). Wait,
  // but not forever.
  const forgotten = [...known.values()].filter((record) => !current.has(record.meterPointId) && !online.has(record.meterPointId)
    && input.now.getTime() - Date.parse(record.notifiedAt) > FORGET_AFTER_MS);
  const messages: TelegramMessage[] = [];
  // The gateway looks down when none of the meters behind it is online.
  const gatewayDown = (key: string) => ![...gateways].some(([meterPointId, gateway]) => gateway.key === key && online.has(meterPointId));
  for (const split of splitByGateway(fresh, (meter) => gateways.get(meter.meterPointId))) {
    for (const group of clusterByTime(split.items, (meter) => meter.since)) {
      const meters: QuietMeter[] = group.map((meter) => ({ id: meter.meterPointId, name: meter.name, since: meter.since }));
      // The whole site: Tuya has none of its meters online right now.
      const everyMeter = meters.length > 1 && online.size === 0;
      messages.push({
        key: `live-offline:${shortId(meters.map((meter) => `${meter.id}@${meter.since}`).sort().join(","))}`,
        role: "operations",
        text: offlineTelegramText({
          site, timezone, meters, everyMeter, live: true, link,
          ...(split.gateway ? { gateway: { ...(split.gateway.name ? { name: split.gateway.name } : {}), allDown: gatewayDown(split.gateway.key) } } : {}),
        }),
      });
    }
  }
  const backAt = input.now.toISOString();
  for (const split of splitByGateway(back, (record) => gateways.get(record.meterPointId))) {
    for (const group of clusterByTime(split.items, (record) => record.offlineSince)) {
      const meters: QuietMeter[] = group.map((record) => ({ id: record.meterPointId, name: record.meterName, since: record.offlineSince }));
      messages.push({
        key: `live-back:${shortId(meters.map((meter) => `${meter.id}@${meter.since}`).sort().join(","))}`,
        role: "operations",
        text: backTelegramText({ site, timezone, meters, back: backAt, live: true, link, ...(split.gateway?.name ? { gateway: split.gateway.name } : {}) }),
      });
    }
  }
  store.recordLiveOffline(projectId, fresh.map((meter) => ({ meterPointId: meter.meterPointId, meterName: meter.name, offlineSince: meter.since })), input.now);
  store.clearLiveOffline(projectId, [...back, ...forgotten].map((record) => record.meterPointId));
  return messages;
}

const withBreak = (link: string): string => (link ? `\n\n${link}` : "");

export type EnergyLiveTelegramAlerts = {
  /** After a site's live check. Never throws. */
  check(projectId: string): Promise<LiveTelegramRun | undefined>;
};

/** The live Telegram messages as the server runs them, after each site's 15-minute live check. */
export const createEnergyLiveTelegramAlerts = (input: {
  metadataStore: MetadataStore; env?: NodeJS.ProcessEnv; telegram?: TelegramDelivery; now?: () => Date;
}): EnergyLiveTelegramAlerts => {
  const env = input.env ?? process.env;
  const telegram = input.telegram ?? createPlatformTelegramDelivery(input.metadataStore, env);
  const now = input.now ?? (() => new Date());
  const publicBaseUrl = loadPasswordAuthConfig(env).publicBaseUrl;
  return {
    async check(projectId) {
      if (!telegram.enabled) return undefined;
      const run = await runLiveTelegramAlerts({ metadataStore: input.metadataStore, projectId, now: now(), telegram, publicBaseUrl });
      if (run.queued || run.sent || run.failures) log.info("live-telegram", { project_id: projectId, queued: run.queued, sent: run.sent, failures: run.failures });
      return run;
    },
  };
};
