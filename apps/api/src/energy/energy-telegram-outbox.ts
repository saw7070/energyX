/**
 * Telegram messages for a site's alerts, beside the emails. Each alert check puts its messages in the site's Telegram
 * outbox (packages/metadata energyiq-telegram-store.ts) in the same transaction as the alerts themselves, keyed per
 * alert, so a message is written once however often the check runs; then the outbox is sent.
 *
 * - The alerts chat gets every alert the site raises: budget, overnight use, peak demand, meter alerts and unusual use.
 * - The operations chat gets meters and gateways that stop sending or go offline, and their return, so someone can go
 *   on site. Without one, the alerts chat gets those too.
 *
 * Nothing is written for a chat that is not set, and nothing is sent without a bot token (saved in Admin → Telegram
 * bot, or the server setting TELEGRAM_BOT_TOKEN). Sending never throws: a message that fails waits for the next check
 * (for up to a day, at most eight tries), and Telegram being slow or unreachable stops only the rest of that site's
 * messages until then. When Telegram says a group was upgraded and has a new ID, the site's chat ID is changed to it
 * and the message sent there.
 *
 * Messages are short: the alert's email subject (which names the site), its first paragraph, and the link to open it.
 */
import type { DatabaseSync } from "node:sqlite";
import { EnergyIqTelegramStore, type EnergyIqTelegramChatRole } from "@datafoundry/metadata";

import { logger } from "../observability/logger.js";
import type { AlertEmail } from "./energy-alert-emails.js";
import { TelegramSendError, type TelegramDelivery } from "./energy-telegram-delivery.js";

const log = logger.child({ component: "telegram-alert" });
const HOUR_MS = 3_600_000;
/** A message still unsent after this long is not news any more: it stays in the outbox, unsent, for the record. */
export const TELEGRAM_MAX_AGE_MS = 24 * HOUR_MS;
/** A message that failed this many times (a wrong chat ID, the bot removed from the group) is given up on. */
export const TELEGRAM_MAX_ATTEMPTS = 8;
/** At most this many messages per site each time, so a backlog never holds up a check for long. */
const PER_SEND = 10;
/** The list of meters in one message stops after this many. */
const MAX_LISTED = 12;

export type TelegramMessage = { key: string; role: EnergyIqTelegramChatRole; text: string };

/** "Open in EnergyX: …" for a page of the site, or empty without a public address. */
export const openInEnergyX = (publicBaseUrl: string | undefined, path: string, params: Record<string, string>): string => {
  const base = publicBaseUrl?.replace(/\/$/u, "") ?? "";
  return base ? `Open in EnergyX: ${base}${path}?${new URLSearchParams(params)}` : "";
};

/** An alert email made short for Telegram: its subject, its first paragraph, an optional note, and its link. */
export const telegramText = (email: AlertEmail, note?: string): string => {
  const parts = email.text.split(/\n{2,}/u).map((part) => part.trim()).filter(Boolean);
  const link = parts.find((part) => part.startsWith("Open in EnergyX:"));
  const first = parts.find((part) => !part.startsWith("Open in EnergyX:"));
  return [email.subject, first, note, link].filter(Boolean).join("\n\n");
};

/** Whether either of the site's chats is set; with neither, there is nothing to write or watch. */
export const telegramChatsSet = (db: DatabaseSync, projectId: string): boolean => {
  const chats = new EnergyIqTelegramStore(db).getChats(projectId);
  return Boolean(chats.alertsChatId || chats.operationsChatId);
};

/**
 * Writes messages to the site's outbox, each once (by key), leaving out those for a chat that is not set. Call it inside
 * the transaction that records the alerts. Returns how many were written.
 */
export const queueTelegramMessages = (input: { db: DatabaseSync; projectId: string; messages: readonly TelegramMessage[]; now: Date }): number => {
  if (!input.messages.length) return 0;
  const store = new EnergyIqTelegramStore(input.db);
  let queued = 0;
  for (const message of input.messages) {
    if (!store.chatFor(input.projectId, message.role)) continue;
    if (store.enqueue({ projectId: input.projectId, key: message.key, role: message.role, text: message.text, now: input.now })) queued += 1;
  }
  return queued;
};

/** Each site's outbox being sent right now, so two checks (the hourly one and the live one) take turns. */
const sending = new Map<string, Promise<unknown>>();

/**
 * Sends a site's waiting messages, oldest first. Never throws: whatever goes wrong is logged and the message is tried
 * again at the next check. Two checks of one site never send at once: the second waits, then finds them already sent.
 */
export async function sendTelegramMessages(input: { db: DatabaseSync; projectId: string; telegram: TelegramDelivery; now: Date }): Promise<{ sent: string[]; failures: number }> {
  if (!input.telegram.enabled) return { sent: [], failures: 0 };
  const run = (sending.get(input.projectId) ?? Promise.resolve()).catch(() => undefined).then(() => sendNow(input));
  sending.set(input.projectId, run);
  try {
    return await run;
  } catch (error) {
    log.warn("outbox-failed", { project_id: input.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    return { sent: [], failures: 1 };
  } finally {
    if (sending.get(input.projectId) === run) sending.delete(input.projectId);
  }
}

async function sendNow(input: { db: DatabaseSync; projectId: string; telegram: TelegramDelivery; now: Date }): Promise<{ sent: string[]; failures: number }> {
  const store = new EnergyIqTelegramStore(input.db);
  store.prune(input.projectId, input.now);
  const pending = store.pending(input.projectId, new Date(input.now.getTime() - TELEGRAM_MAX_AGE_MS).toISOString(), TELEGRAM_MAX_ATTEMPTS).slice(0, PER_SEND);
  const sent: string[] = [];
  let failures = 0;
  for (const message of pending) {
    // A chat cleared since the message was written: it waits, in case the chat is set again while it is news.
    const chatId = store.chatFor(input.projectId, message.role);
    if (!chatId) continue;
    try {
      await sendFollowingUpgrade({ store, projectId: input.projectId, telegram: input.telegram, chatId, text: message.text, now: input.now });
      store.markSent(input.projectId, message.key, input.now);
      sent.push(message.key);
    } catch (error) {
      failures += 1;
      const reason = error instanceof TelegramSendError ? error.reason : "failed";
      store.markFailed(input.projectId, message.key, error instanceof Error ? error.message : "unknown", input.now);
      log.warn("send-failed", { project_id: input.projectId, message: message.key.split(":")[0], role: message.role, reason, attempts: message.attempts + 1 });
      // Telegram unreachable, asking to wait, or refusing the token: the rest wait for the next check rather than fail too.
      if (reason === "unreachable" || reason === "rate-limited" || reason === "token-rejected" || reason === "not-configured") break;
    }
  }
  if (sent.length) log.info("sent", { project_id: input.projectId, count: sent.length });
  return { sent, failures };
}

/**
 * Sends one message. When Telegram answers that the group was upgraded (it then has a new chat ID), the site's chat
 * IDs that pointed at the old group are changed to the new one and the message is sent there.
 */
export async function sendFollowingUpgrade(input: { store: EnergyIqTelegramStore; projectId: string; telegram: TelegramDelivery; chatId: string; text: string; now: Date }): Promise<void> {
  try {
    await input.telegram.send(input.chatId, input.text);
  } catch (error) {
    if (!(error instanceof TelegramSendError) || error.reason !== "chat-upgraded" || !error.newChatId) throw error;
    const chats = input.store.getChats(input.projectId);
    input.store.setChats(input.projectId, {
      ...(chats.alertsChatId === input.chatId ? { alertsChatId: error.newChatId } : {}),
      ...(chats.operationsChatId === input.chatId ? { operationsChatId: error.newChatId } : {}),
    }, "telegram", input.now);
    log.info("chat-upgraded", { project_id: input.projectId });
    await input.telegram.send(error.newChatId, input.text);
  }
}

// ---------------------------------------------------------------- meters that stop and come back

export type QuietMeter = { id: string; name: string; since: string };

/**
 * Items split by the gateway they are behind, keeping their order: one group per known gateway, then one of the items
 * whose gateway is not known (no `gateway`).
 */
export const splitByGateway = <T, G extends { key: string }>(items: readonly T[], gatewayOf: (item: T) => G | undefined): Array<{ gateway?: G; items: T[] }> => {
  const known = new Map<string, { gateway: G; items: T[] }>();
  const unknown: T[] = [];
  for (const item of items) {
    const gateway = gatewayOf(item);
    if (!gateway) {
      unknown.push(item);
      continue;
    }
    const group = known.get(gateway.key) ?? { gateway, items: [] };
    group.items.push(item);
    known.set(gateway.key, group);
  }
  return [...known.values(), ...(unknown.length ? [{ items: unknown }] : [])];
};

/** Items whose time is within an hour of the first of their group, together; oldest first. */
export const clusterByTime = <T>(items: readonly T[], at: (item: T) => string, windowMs = HOUR_MS): T[][] => {
  const groups: T[][] = [];
  let start = Number.NEGATIVE_INFINITY;
  for (const item of [...items].sort((left, right) => at(left).localeCompare(at(right)))) {
    const time = Date.parse(at(item));
    if (groups.length && time - start <= windowMs) {
      groups.at(-1)!.push(item);
      continue;
    }
    groups.push([item]);
    start = time;
  }
  return groups;
};

const formatTime = (value: string, timezone: string): string =>
  new Date(value).toLocaleString("en-SG", { timeZone: timezone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).replace(/[\u2009\u202f]/gu, " ");

const listed = (meters: readonly QuietMeter[]): string => [
  ...meters.slice(0, MAX_LISTED).map((meter) => `- ${meter.name}`),
  ...(meters.length > MAX_LISTED ? [`- and ${meters.length - MAX_LISTED} more`] : []),
].join("\n");

/**
 * The gateway a group of meters is behind, when Tuya says so (energy-meter-gateways.ts): its name, and whether every
 * meter behind it has stopped (`allDown`: the gateway itself is most likely down) or some are still sending (the
 * gateway is fine; the meters that stopped are the ones to check).
 */
export type QuietGateway = { name?: string; allDown: boolean };

/**
 * The operations message for meters that stopped sending (`live`: Tuya reports them offline) within an hour of each
 * other. With their `gateway` known it says whether that gateway looks down. Without it, two or more together most
 * likely share a gateway that lost power or its internet connection, so someone should go and look; `everyMeter` says
 * the whole site went quiet.
 */
export const offlineTelegramText = (input: { site: string; timezone: string; meters: readonly QuietMeter[]; everyMeter: boolean; live: boolean; link: string; gateway?: QuietGateway }): string => {
  const { site, meters, live } = input;
  const since = [...meters].map((meter) => meter.since).sort()[0] ?? new Date().toISOString();
  const when = formatTime(since, input.timezone);
  if (input.gateway) return gatewayOfflineText({ ...input, gateway: input.gateway, when });
  if (meters.length === 1) {
    return [
      `${site}: ${meters[0]!.name} ${live ? "has gone offline" : "has stopped sending readings"}`,
      `${live ? "Offline" : "Nothing received"} since ${when}. Please check that it still has power, and that its gateway or Wi-Fi is online.`,
      input.link,
    ].filter(Boolean).join("\n\n");
  }
  const verb = live ? "went offline" : "stopped sending readings";
  return [
    input.everyMeter ? `${site}: all ${meters.length} meters ${verb}` : `${site}: ${meters.length} meters ${verb} at about the same time`,
    input.everyMeter
      ? `Every meter at the site has ${live ? "been offline" : "sent nothing"} since about ${when}. It looks like the gateway, or its power or internet connection, is down. Please send someone to check on site.`
      : `They have ${live ? "been offline" : "sent nothing"} since about ${when}, within an hour of each other. It looks like the gateway they share, or its power or internet connection, is down. Please send someone to check on site.`,
    listed(meters),
    input.link,
  ].filter(Boolean).join("\n\n");
};

/** offlineTelegramText for meters whose gateway is known. */
const gatewayOfflineText = (input: { site: string; meters: readonly QuietMeter[]; live: boolean; link: string; gateway: QuietGateway; when: string }): string => {
  const { site, meters, live, gateway, when } = input;
  const one = meters.length === 1;
  const named = gateway.name ?? (one ? "its gateway" : "their gateway");
  const stopped = live ? (one ? "has gone offline" : "went offline") : (one ? "has stopped sending readings" : "stopped sending readings");
  const headline = one
    ? `${site}: ${meters[0]!.name} ${stopped}${gateway.name ? ` (behind ${gateway.name})` : ""}`
    : `${site}: ${meters.length} meters behind ${named} ${stopped}${gateway.allDown ? "" : " at about the same time"}`;
  const since = one ? `${live ? "Offline" : "Nothing received"} since ${when}.` : `They have ${live ? "been offline" : "sent nothing"} since about ${when}.`;
  const advice = gateway.allDown
    ? one
      ? `It is the only meter behind ${named}, so please check that both still have power and that the gateway is online.`
      : `Every meter behind ${named} has stopped, so the gateway, or its power or internet connection, is most likely down. Please send someone to check on site.`
    : `Other meters behind ${named} are still ${live ? "online" : "sending"}, so the gateway looks fine. Please check ${one ? "this meter's" : "these meters'"} power (${one ? "its" : "their"} breaker) and that ${one ? "it is" : "they are"} within range of the gateway.`;
  return [headline, `${since} ${advice}`, one ? "" : listed(meters), input.link].filter(Boolean).join("\n\n");
};

/** The operations message for meters sending again (`live`: back online), with when they stopped and came back. */
export const backTelegramText = (input: { site: string; timezone: string; meters: readonly QuietMeter[]; back: string; live: boolean; link: string; gateway?: string }): string => {
  const { site, meters, live } = input;
  const since = [...meters].map((meter) => meter.since).sort()[0] ?? input.back;
  const who = meters.length === 1 ? meters[0]!.name : `${meters.length} meters${input.gateway ? ` behind ${input.gateway}` : ""}`;
  return [
    `${site}: ${who} ${meters.length === 1 ? "is" : "are"} ${live ? "back online" : "sending readings again"}`,
    `${live ? "Offline" : "No readings"} from ${formatTime(since, input.timezone)} to ${formatTime(input.back, input.timezone)}. Nothing more to do unless it happens again.`,
    meters.length > 1 ? listed(meters) : "",
    input.link,
  ].filter(Boolean).join("\n\n");
};
