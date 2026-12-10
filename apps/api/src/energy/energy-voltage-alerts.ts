/**
 * Low voltage, from the 15-minute live check, for sites with a live connection.
 *
 * The live check reads each meter's voltage with its energy (energy-live-voltage.ts). A meter's voltage is low when its
 * lowest phase with supply stays below the site's level (207 V by default: 230 V less 10%) at two or more checks in a
 * row, for at least the site's time (10 minutes by default). With a check every 15 minutes that is the second low check:
 * one low reading is never enough. It is over once every phase is back at the site's normal level (216 V by default).
 * A meter offline, or one that gives no voltage, is never judged: it neither raises nor ends an alert (an alert whose
 * meters give no voltage for six hours is let go quietly).
 *
 * Meters behind the same gateway (energy-meter-gateways.ts) that are low together are one alert and one message, named
 * after the gateway ("Voltage low on 3 meters behind Gateway 264F board: lowest 198 V since 9:40 pm"). Meters whose
 * gateway is not known are grouped by time instead: those that went low within an hour of each other. A meter that
 * goes low while its group's alert is open joins it without a second message.
 *
 * It goes where the other site alerts go: the bell (for the people who run the site), the alert email (with the
 * budget and overnight alerts' recipients, when ENERGYIQ_ALERT_EMAILS_ENABLED=true), and the Telegram alerts chat, each
 * once when it opens and once when the voltage is back to normal. The levels, the time and an on/off switch are per
 * site (Targets → Low voltage). Off for every site with ENERGYIQ_VOLTAGE_ALERTS_ENABLED=false, or with all meter alerts
 * (ENERGYIQ_METER_ALERTS_ENABLED=false). Nothing here calls Tuya.
 */
import { EnergyIqLiveMeterStore, type EnergyIqLiveVoltageSample, type EnergyIqVoltageAlertSettings, type MetadataStore } from "@datafoundry/metadata";

import { loadPasswordAuthConfig } from "../auth/config.js";
import { createMailDelivery, type MailDelivery } from "../email/mail-delivery.js";
import { logger } from "../observability/logger.js";
import type { AlertEmail } from "./energy-alert-emails.js";
import { livePublishedMeters } from "./energy-live-readings.js";
import { gaveVoltageRecently, lowVoltageSpell, phaseName, VOLTAGE_SAMPLE_KEEP_MS, voltageBackAt, type LowVoltageSpell } from "./energy-live-voltage.js";
import { MeterAlertStore, type MeterAlertAudience, type MeterAlertRecord } from "./energy-meter-alert-store.js";
import { compactLocal, drainMeterAlertEmails, shortId, type MeterAlertChanges } from "./energy-meter-alerts.js";
import { readMeterGateways, type MeterGateway } from "./energy-meter-gateways.js";
import type { TelegramDelivery } from "./energy-telegram-delivery.js";
import { clusterByTime, openInEnergyX, queueTelegramMessages, sendTelegramMessages, telegramChatsSet, telegramText, type TelegramMessage } from "./energy-telegram-outbox.js";
import { createPlatformTelegramDelivery } from "./energy-telegram-token.js";

const log = logger.child({ component: "voltage-alert" });
const HOUR_MS = 3_600_000;
/** Normal mains voltage in Singapore and Malaysia, for the alert text. */
const NOMINAL_VOLTS = 230;

/** Whether the low-voltage alert runs: on unless switched off, and never with the meter alerts switched off. */
export const voltageAlertsEnabled = (env: Record<string, string | undefined>): boolean =>
  env.ENERGYIQ_VOLTAGE_ALERTS_ENABLED?.trim().toLowerCase() !== "false" && env.ENERGYIQ_METER_ALERTS_ENABLED?.trim().toLowerCase() !== "false";

/** One meter in a low-voltage alert. `phase` is set on a three-phase meter; `back` once its voltage is back to normal. */
type VoltageEntry = { id: string; name: string; since: string; lowestVolts: number; phase?: string; back?: string };

const entriesOf = (payload: Record<string, unknown>): VoltageEntry[] =>
  Array.isArray(payload.meters) ? (payload.meters as unknown[]).flatMap((item) => {
    const entry = item as Partial<VoltageEntry> | null;
    return entry && typeof entry.id === "string" && typeof entry.since === "string" && typeof entry.lowestVolts === "number"
      ? [{
        id: entry.id, name: String(entry.name ?? entry.id), since: entry.since, lowestVolts: entry.lowestVolts,
        ...(typeof entry.phase === "string" ? { phase: entry.phase } : {}), ...(typeof entry.back === "string" ? { back: entry.back } : {}),
      }]
      : [];
  }) : [];

/** The meters, when the first went low, and the lowest voltage among them (with its phase). */
const summary = (entries: readonly VoltageEntry[]): Record<string, unknown> => {
  const lowest = entries.reduce((best, entry) => (entry.lowestVolts < best.lowestVolts ? entry : best), entries[0]!);
  return {
    meters: entries,
    since: entries.map((entry) => entry.since).sort()[0]!,
    lowestVolts: lowest.lowestVolts,
    ...(lowest.phase ? { phase: lowest.phase } : { phase: undefined }),
  };
};

const fromSpell = (id: string, name: string, spell: LowVoltageSpell): VoltageEntry => {
  const phase = phaseName(spell.lowestPhase);
  return { id, name, since: spell.since, lowestVolts: spell.lowestVolts, ...(phase ? { phase } : {}) };
};

/**
 * Brings the site's low-voltage alerts in line with the latest checks: opens one for each group of meters newly low,
 * adds meters newly low to their group's open alert, updates the lowest voltage, and resolves an alert once all its
 * meters are back to normal (`back`), or quietly (`cleared`) once they are gone from the site or give no voltage.
 * Checking the same voltages again changes nothing. With the site's switch off, open alerts are closed quietly.
 */
export function evaluateVoltageAlerts(input: {
  store: MeterAlertStore;
  projectId: string;
  timezone: string;
  /** The site's live meters in use, with the names people gave them. */
  meters: ReadonlyArray<{ id: string; name: string }>;
  samples: ReadonlyMap<string, readonly EnergyIqLiveVoltageSample[]>;
  gateways: ReadonlyMap<string, MeterGateway>;
  settings: Pick<EnergyIqVoltageAlertSettings, "enabled" | "lowVolts" | "clearVolts" | "minutes">;
  now: Date;
}): MeterAlertChanges {
  const { store, projectId, settings, now } = input;
  const nowMs = now.getTime();
  const changes: MeterAlertChanges = { opened: [], resolved: [] };
  const resolve = (alert: MeterAlertRecord, payload: Record<string, unknown>) => {
    if (store.resolve(projectId, alert.key, payload, now)) changes.resolved.push(store.get(projectId, alert.key)!);
  };
  const open = store.list(projectId, { status: "open", kind: "low_voltage" });
  if (!settings.enabled) {
    for (const alert of open) resolve(alert, { ...alert.payload, ongoing: false, cleared: true });
    return changes;
  }
  const names = new Map(input.meters.map((meter) => [meter.id, meter.name]));
  const samplesOf = (id: string) => input.samples.get(id) ?? [];
  const spells = new Map<string, LowVoltageSpell>();
  for (const meter of input.meters) {
    const spell = lowVoltageSpell(samplesOf(meter.id), settings, nowMs);
    if (spell) spells.set(meter.id, spell);
  }

  // ---------- open alerts: still low, back to normal, or let go
  const claimed = new Set<string>();
  const stillOpen: Array<{ alert: MeterAlertRecord; entries: VoltageEntry[] }> = [];
  for (const alert of open) {
    const entries = entriesOf(alert.payload).map((entry): VoltageEntry => {
      const spell = spells.get(entry.id);
      if (spell) {
        claimed.add(entry.id);
        // Low again after being back: it is in the alert's spell once more.
        const low: VoltageEntry = { ...entry };
        delete low.back;
        const fresh = fromSpell(entry.id, names.get(entry.id) ?? entry.name, spell);
        return fresh.lowestVolts < low.lowestVolts ? { ...low, name: fresh.name, lowestVolts: fresh.lowestVolts, ...(fresh.phase ? { phase: fresh.phase } : {}) } : { ...low, name: fresh.name };
      }
      if (entry.back) return entry;
      const back = voltageBackAt(samplesOf(entry.id), settings.clearVolts, nowMs);
      return back ? { ...entry, back } : entry;
    });
    if (!entries.length) {
      resolve(alert, { ...alert.payload, ongoing: false, cleared: true });
      continue;
    }
    // Settled: back to normal, no longer a live meter of the site, or no voltage from it for six hours.
    const settled = (entry: VoltageEntry) => Boolean(entry.back) || !names.has(entry.id) || !gaveVoltageRecently(input.samples.get(entry.id));
    if (entries.every(settled)) {
      const backs = entries.map((entry) => entry.back);
      // Every meter seen back to normal is news; meters that went quiet or left the site end it without a message.
      resolve(alert, { ...alert.payload, ...summary(entries), ongoing: false, ...(backs.every(Boolean) ? { back: (backs as string[]).sort().at(-1)! } : { cleared: true }) });
      continue;
    }
    stillOpen.push({ alert, entries });
  }

  // ---------- meters newly low: by gateway when it is known, otherwise by time
  const fresh = [...spells].filter(([id]) => !claimed.has(id)).map(([id, spell]) => ({ entry: fromSpell(id, names.get(id)!, spell), gateway: input.gateways.get(id) }));
  const groups: Array<{ subject: string; gateway?: MeterGateway; entries: VoltageEntry[] }> = [];
  const byGateway = new Map<string, { gateway: MeterGateway; entries: VoltageEntry[] }>();
  for (const item of fresh) {
    if (!item.gateway) continue;
    const group = byGateway.get(item.gateway.key) ?? { gateway: item.gateway, entries: [] };
    group.entries.push(item.entry);
    byGateway.set(item.gateway.key, group);
  }
  for (const [key, group] of byGateway) groups.push({ subject: `gateway:${key}`, gateway: group.gateway, entries: group.entries });
  for (const cluster of clusterByTime(fresh.filter((item) => !item.gateway).map((item) => item.entry), (entry) => entry.since)) {
    groups.push({ subject: `meter:${cluster[0]!.id}`, entries: cluster });
  }
  for (const group of groups) {
    const first = group.entries.map((entry) => entry.since).sort()[0]!;
    // The group's alert is already open: the same gateway, or for meters whose gateway is not known, one that started
    // within the hour.
    const joining = stillOpen.find(({ alert }) => (group.gateway
      ? alert.subject === group.subject
      : alert.subject.startsWith("meter:") && Math.abs(Date.parse(String(alert.payload.since ?? "")) - Date.parse(first)) <= HOUR_MS));
    if (joining) {
      joining.entries.push(...group.entries);
      continue;
    }
    const key = `low-voltage:${shortId(group.subject)}:${compactLocal(Date.parse(first), input.timezone)}`;
    const payload = {
      ...summary(group.entries),
      ...(group.gateway?.name ? { gateway: group.gateway.name } : {}),
      lowVolts: settings.lowVolts, clearVolts: settings.clearVolts, minutes: settings.minutes, ongoing: true,
    };
    if (store.open({ projectId, key, kind: "low_voltage", audience: "operators", subject: group.subject, payload, now }) !== "exists") {
      changes.opened.push(store.get(projectId, key)!);
    }
  }
  for (const { alert, entries } of stillOpen) store.update(projectId, alert.key, JSON.parse(JSON.stringify({ ...alert.payload, ...summary(entries), ongoing: true })) as Record<string, unknown>, now);
  return changes;
}

// ---------------------------------------------------------------- messages

const plain = (text: string): string => text.replace(/[\u2009\u202f]/gu, " ");
const localDate = (ms: number, timezone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
/** "9:40 pm" on the day of `now`; "9 Dec, 9:40 pm" before it. */
const when = (iso: string, timezone: string, now: Date): string => {
  const at = new Date(iso);
  return localDate(at.getTime(), timezone) === localDate(now.getTime(), timezone)
    ? plain(at.toLocaleTimeString("en-SG", { timeZone: timezone, hour: "numeric", minute: "2-digit" }))
    : plain(at.toLocaleString("en-SG", { timeZone: timezone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }));
};
const volts = (value: number): string => `${new Intl.NumberFormat("en-SG", { maximumFractionDigits: 1 }).format(value)} V`;
const onPhase = (phase: unknown): string => (typeof phase === "string" && phase ? ` on phase ${phase}` : "");

/** Who the alert is about: a meter's name, or "3 meters behind Gateway 264F board", or "3 meters". */
const whoOf = (entries: readonly VoltageEntry[], gateway: unknown): string =>
  entries.length === 1 ? entries[0]!.name : `${entries.length} meters${typeof gateway === "string" && gateway ? ` behind ${gateway}` : ""}`;

/**
 * The email for a low-voltage alert that opened, or (`back`) for one whose voltage is back to normal. Its first
 * paragraph is the whole news, so the Telegram message (subject, first paragraph, link) says it too.
 */
export function voltageAlertEmail(input: { site: string; timezone: string; alert: MeterAlertRecord; back?: boolean; link: string; now: Date }): AlertEmail | null {
  const { site, timezone, alert, now } = input;
  const payload = alert.payload;
  const entries = entriesOf(payload);
  if (!entries.length || typeof payload.lowestVolts !== "number" || typeof payload.since !== "string") return null;
  const who = whoOf(entries, payload.gateway);
  if (input.back) {
    if (typeof payload.back !== "string") return null;
    const clear = typeof payload.clearVolts === "number" ? payload.clearVolts : 216;
    return {
      key: `${alert.key}:back`,
      subject: `${site}: voltage back to normal on ${who}`,
      text: [
        `Voltage on ${who} was low from ${when(payload.since, timezone, now)} to ${when(payload.back, timezone, now)} (lowest ${volts(payload.lowestVolts)}) and is back to ${volts(clear)} or more.`,
        "",
        "Nothing more to do unless it happens again.",
      ].join("\n") + input.link,
    };
  }
  const low = typeof payload.lowVolts === "number" ? payload.lowVolts : 207;
  const minutes = typeof payload.minutes === "number" ? payload.minutes : 10;
  return {
    key: alert.key,
    subject: `${site}: voltage low on ${who}`,
    text: [
      `Voltage low on ${who}: lowest ${volts(payload.lowestVolts)}${entries.length === 1 ? onPhase(payload.phase) : ""} since ${when(payload.since, timezone, now)}.`,
      ...(entries.length > 1 ? ["", ...entries.map((entry) => `- ${entry.name}: lowest ${volts(entry.lowestVolts)}${onPhase(entry.phase)}`)] : []),
      "",
      `It has stayed below ${volts(low)} for ${minutes} minutes or more (normal is about ${volts(NOMINAL_VOLTS)}). Low voltage can make motors, pumps and air-conditioners run hot and lights flicker. Worth asking your electrician to check the supply.`,
    ].join("\n") + input.link,
  };
}

/** The emails a check's changes call for: one for each alert that opened, one for each whose voltage is back to normal. */
export function voltageAlertEmails(input: { changes: MeterAlertChanges; site: string; timezone: string; projectId: string; publicBaseUrl?: string; now: Date }): Array<AlertEmail & { audience: MeterAlertAudience }> {
  const link = openInEnergyX(input.publicBaseUrl, "/energyiq/project-configuration", { projectId: input.projectId, tab: "availability" });
  const base = { site: input.site, timezone: input.timezone, link: link ? `\n\n${link}` : "", now: input.now };
  return [
    ...input.changes.opened.map((alert) => voltageAlertEmail({ ...base, alert })),
    ...input.changes.resolved.map((alert) => voltageAlertEmail({ ...base, alert, back: true })),
  ].flatMap((email) => (email ? [{ ...email, audience: "operators" as const }] : []));
}

/** The same news for the site's Telegram alerts chat, shortened from the emails. */
export const voltageAlertTelegrams = (input: Parameters<typeof voltageAlertEmails>[0]): TelegramMessage[] =>
  voltageAlertEmails(input).map((email) => ({ key: `voltage:${email.key}`, role: "alerts", text: telegramText(email) }));

// ---------------------------------------------------------------- running it

export type VoltageAlertRun = { checked: boolean; opened: MeterAlertRecord[]; resolved: MeterAlertRecord[]; emailed: string[]; emailFailures: number };
type Send = (message: { to: string[]; subject: string; text: string }) => Promise<void>;

/**
 * Judges one live site's latest voltages and sends whatever that raised or ended. The alerts and the emails and
 * Telegram messages about them are saved in one transaction, then sent. A failure to write a message never fails the
 * check.
 */
export async function runVoltageAlerts(input: {
  metadataStore: MetadataStore; projectId: string; now: Date; env?: Record<string, string | undefined>; send?: Send; telegram?: TelegramDelivery; publicBaseUrl?: string;
}): Promise<VoltageAlertRun> {
  const env = input.env ?? process.env;
  const none: VoltageAlertRun = { checked: false, opened: [], resolved: [], emailed: [], emailFailures: 0 };
  if (!voltageAlertsEnabled(env)) return none;
  const db = input.metadataStore.db;
  const live = new EnergyIqLiveMeterStore(db);
  const settings = live.getVoltageAlertSettings(input.projectId);
  const store = new MeterAlertStore(db);
  const samples = live.readVoltageSamples(input.projectId, new Date(input.now.getTime() - VOLTAGE_SAMPLE_KEEP_MS));
  // Nothing read and nothing open: nothing to judge.
  if (!samples.size && !store.list(input.projectId, { status: "open", kind: "low_voltage" }).length) return none;
  const project = input.metadataStore.energyIq.getProject(input.projectId);
  const published = livePublishedMeters(input.metadataStore, input.projectId);
  const meters = [...published.names].filter(([id]) => !published.notInUse.has(id)).map(([id, name]) => ({ id, name }));
  const emailsOn = Boolean(input.send) && env.ENERGYIQ_ALERT_EMAILS_ENABLED?.trim() === "true";
  const telegram = input.telegram?.enabled ? input.telegram : undefined;
  let emailsQueued = false;
  let telegramQueued = 0;
  const changes = store.transaction(() => {
    const found = evaluateVoltageAlerts({
      store, projectId: input.projectId, timezone: published.timezone, meters, samples, gateways: readMeterGateways(db, input.projectId), settings, now: input.now,
    });
    const messages = { changes: found, site: project.name, timezone: published.timezone, projectId: input.projectId, now: input.now, ...(input.publicBaseUrl ? { publicBaseUrl: input.publicBaseUrl } : {}) };
    if (emailsOn) {
      for (const email of voltageAlertEmails(messages)) {
        emailsQueued = store.enqueueEmail({ projectId: input.projectId, key: email.key, audience: email.audience, subject: email.subject, text: email.text, now: input.now }) || emailsQueued;
      }
    }
    if (telegram) {
      try {
        if (telegramChatsSet(db, input.projectId)) telegramQueued = queueTelegramMessages({ db, projectId: input.projectId, now: input.now, messages: voltageAlertTelegrams(messages) });
      } catch (error) {
        log.warn("telegram-failed", { project_id: input.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
      }
    }
    return found;
  });
  // Sent now: within the quarter-hour is the point.
  const sent = emailsOn && emailsQueued
    ? await drainMeterAlertEmails({ metadataStore: input.metadataStore, projectId: input.projectId, store, send: input.send!, env, now: input.now })
    : { emailed: [], failures: 0 };
  if (telegram && telegramQueued) await sendTelegramMessages({ db, projectId: input.projectId, telegram, now: input.now });
  return { checked: true, ...changes, emailed: sent.emailed, emailFailures: sent.failures };
}

export type EnergyVoltageAlerts = {
  /** After a site's live check. Never throws; a failure is logged and the next check tries again. */
  check(projectId: string): Promise<VoltageAlertRun | undefined>;
};

/** The low-voltage alert as the server runs it, after each site's 15-minute live check. */
export const createEnergyVoltageAlerts = (input: {
  metadataStore: MetadataStore; env?: NodeJS.ProcessEnv; delivery?: MailDelivery; telegram?: TelegramDelivery; now?: () => Date;
}): EnergyVoltageAlerts => {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const delivery = input.delivery ?? createMailDelivery(env);
  const telegram = input.telegram ?? createPlatformTelegramDelivery(input.metadataStore, env);
  const publicBaseUrl = loadPasswordAuthConfig(env).publicBaseUrl;
  return {
    async check(projectId) {
      if (!voltageAlertsEnabled(env)) return undefined;
      try {
        const run = await runVoltageAlerts({
          metadataStore: input.metadataStore, projectId, now: now(), env,
          ...(publicBaseUrl ? { publicBaseUrl } : {}),
          ...(delivery.mode !== "off" ? { send: delivery.send } : {}),
          ...(telegram.enabled ? { telegram } : {}),
        });
        if (run.opened.length || run.resolved.length || run.emailed.length || run.emailFailures) {
          log.info("voltage-alerts", { project_id: projectId, opened: run.opened.length, resolved: run.resolved.length, emailed: run.emailed.length, email_failures: run.emailFailures });
        }
        return run;
      } catch (error) {
        log.warn("failed", { project_id: projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
        return undefined;
      }
    },
  };
};
