import type { DatabaseSync } from "node:sqlite";
import { readEnergyMeterDataHealth } from "@datafoundry/data-gateway";
import type { EnergyIqPeakDemandCheck, MetadataStore } from "@datafoundry/metadata";

import { loadPasswordAuthConfig } from "../auth/config.js";
import { createMailDelivery } from "../email/mail-delivery.js";
import { defineBackgroundJob } from "../observability/background-jobs.js";
import { logger } from "../observability/logger.js";
import { withEnergyProjectPublicationReadLock } from "./energy-project-materialization.js";
import { resolveEnergyPublishedMeterPoints } from "./energy-query-context.js";
import { readSiteAlerts } from "./energy-site-alerts.js";
import { readLiveSiteReadings } from "./energy-live-readings.js";
import { quietMeters, readIdleWhenQuietMeters } from "./energy-idle-meters.js";
import { siteAlertRecipients } from "./energy-recipients.js";

/**
 * Alert emails: the same two site problems the bell shows, sent to the people who own the site's workspace, so a
 * facility team hears about them without opening EnergyX.
 * - meters that stopped sending readings (the Overview rule: half a day behind the rest of the site);
 * - a daily live update that did not finish;
 * - meters Tuya has reported offline for half an hour, from the 15-minute live check, so a fault is known within the
 *   hour rather than the next day.
 * - demand at or above the site's warning level, from the same live check, so someone can switch a load off before
 *   it sets the month's maximum demand (at most once a day for the warning and once for going over).
 * Each problem is emailed once: a new set of stopped or offline meters, or a new failure, is a new email. Off unless
 * ENERGYIQ_ALERT_EMAILS_ENABLED=true and SMTP is configured.
 */
const CHECK_INTERVAL_MS = 15 * 60_000;
const log = logger.child({ component: "alert-email" });
export type AlertEmail = { key: string; subject: string; text: string };
/**
 * `idleWhenQuiet`: the 15-minute live check found the meter online and it can rightly use nothing (see
 * readIdleWhenQuietMeters), so a quiet spell means it is using nothing.
 */
export type MeterHealthRow = { meterPointId: string; name: string; status: string; lastReadingAt?: string; idleWhenQuiet?: boolean };

export const collectSiteAlertEmails = (input: {
  metadataStore: MetadataStore;
  projectId: string;
  meters: MeterHealthRow[];
  /** Meters offline right now, from the live check. */
  offline?: Array<{ meterPointId: string; name: string; since: string }>;
  /** The site's power now, from the live check, and its peak demand setting. */
  live?: { powerKw?: number; readAt?: string };
  peak?: EnergyIqPeakDemandCheck;
  publicBaseUrl: string;
}): AlertEmail[] => {
  const project = input.metadataStore.energyIq.getProject(input.projectId);
  const site = project.name;
  const link = (path: string) => input.publicBaseUrl
    ? `\n\nOpen in EnergyX: ${input.publicBaseUrl.replace(/\/$/u, "")}${path}?projectId=${encodeURIComponent(input.projectId)}`
    : "";
  const emails: AlertEmail[] = [];
  const offline = input.offline ?? [];
  if (offline.length > 0) {
    emails.push({
      key: `offline:${offline.map((meter) => `${meter.meterPointId}@${meter.since}`).sort().join(",")}`,
      subject: `${site}: ${offline.length === 1 ? `${offline[0]!.name} went offline` : `${offline.length} meters went offline`}`,
      text: [
        `${offline.length === 1 ? "This meter" : "These meters"} at ${site} went offline and ${offline.length === 1 ? "has" : "have"} not come back:`,
        "",
        ...offline.map((meter) => `- ${meter.name}: offline since ${formatTime(meter.since)}`),
        "",
        "Every hour offline counts against data availability. Worth checking straight away: whether the meter still has power, and whether its Wi-Fi or gateway is online.",
      ].join("\n") + link("/energyiq/project-configuration"),
    });
  }
  // A meter already reported offline above is not reported again as stopped.
  const stopped = stoppedMeters(input.meters).filter((meter) => !offline.some((item) => item.meterPointId === meter.meterPointId));
  if (stopped.length > 0) {
    const since = stopped[0]!.lastReadingAt!;
    emails.push({
      key: `meters:${stopped.map((meter) => meter.meterPointId).sort().join(",")}:${since}`,
      subject: `${site}: ${stopped.length === 1 ? "1 meter has" : `${stopped.length} meters have`} stopped sending readings`,
      text: [
        `${stopped.length === 1 ? "This meter" : "These meters"} at ${site} stopped sending readings while the rest of the site kept reporting:`,
        "",
        ...stopped.map((meter) => `- ${meter.name}: last reading ${formatTime(meter.lastReadingAt!)}`),
        "",
        "Their usage is missing from the figures until they report again. Worth checking: the breaker the meter sits on, whether it still has power, and whether its gateway is online.",
      ].join("\n") + link("/energyiq/project-configuration"),
    });
  }
  const sync = readSiteAlerts({
    metadataStore: input.metadataStore,
    projectId: input.projectId,
    userId: "",
    includeReports: false,
    includeSync: true,
  }).sync;
  if (sync) {
    const reason = sync.reason === "ip-blocked"
      ? "Tuya refused the server's IP address. Add the server's address to the Tuya project's IP allowlist."
      : sync.reason === "sign-in"
        ? "Tuya did not accept the account's key. Check the Access ID and Secret under Facility → Live connection."
        : "The cause is recorded in the server log. EnergyX tries again each hour, up to 3 times, and then at the next daily update.";
    emails.push({
      key: sync.key,
      subject: `${site}: the daily data update did not finish`,
      text: `The daily update for ${site} failed at ${formatTime(sync.failedAt)}, so the latest day's readings are not in EnergyX yet.\n\n${reason}` + link("/energyiq/project-configuration"),
    });
  }
  const peak = livePeakAlertEmail({ site, timezone: project.timezone, ...(input.live ? { live: input.live } : {}), ...(input.peak ? { peak: input.peak } : {}), link: link("/energyiq/key-points") });
  if (peak) emails.push(peak);
  return emails;
};

/**
 * Demand at or above the site's warning level right now, from the 15-minute live check: at most one a day for the
 * warning and one for going over (the key carries the site's date). Null when demand is below it or unknown.
 */
export const livePeakAlertEmail = (input: {
  site: string;
  timezone: string;
  live?: { powerKw?: number; readAt?: string };
  peak?: EnergyIqPeakDemandCheck;
  /** Appended as is: "\n\nOpen in EnergyX: …", or empty. */
  link: string;
}): AlertEmail | null => {
  const limitKw = input.peak?.enabled ? input.peak.limitKw : undefined;
  const powerKw = input.live?.powerKw;
  const readAt = input.live?.readAt;
  if (!limitKw || powerKw === undefined || !readAt || powerKw < limitKw * input.peak!.warnPct / 100) return null;
  const { site } = input;
  const over = powerKw >= limitKw;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: input.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(readAt));
  const share = Math.round(powerKw / limitKw * 100);
  return {
    key: `peak-live:${day}:${over ? "over" : "near"}`,
    subject: over ? `${site}: demand is over its ${formatKw(limitKw)} limit right now` : `${site}: demand is at ${share}% of its limit right now`,
    text: [
      `At ${formatTime(readAt)}, ${site} was drawing ${formatKw(powerKw)}, ${share}% of its ${formatKw(limitKw)} limit.`,
      "",
      "Maximum demand is billed on the month's single highest half-hour. Switching off or delaying a large load now (air-conditioning, pumps, chillers, heaters) keeps it from setting a new peak.",
    ].join("\n") + input.link,
  };
};

const formatKw = (value: number): string => `${new Intl.NumberFormat("en-SG", { maximumFractionDigits: 1 }).format(value)} kW`;

/**
 * The meters that were sending and went quiet, furthest behind first. Same rule as the Overview notice. A Tuya meter
 * sends its total only when it moves, so a meter that uses nothing goes as quiet as one that lost power; one that is
 * idle (online, and able to rightly use nothing: never lighting on a lights-on-hours site nor a meter always on by
 * design) is left out.
 */
export const stoppedMeters = (meters: MeterHealthRow[]): MeterHealthRow[] => quietMeters(meters).filter((meter) => !meter.idleWhenQuiet);

/** The same people as every other site alert: the site's chosen list, or the people who run it. */
export const alertRecipients = (metadataStore: MetadataStore, projectId: string): string[] => siteAlertRecipients(metadataStore, projectId);

/** Send what has not been sent yet; returns the keys that went out. */
export const sendPendingAlertEmails = async (input: {
  metadataStore: MetadataStore;
  projectId: string;
  emails: AlertEmail[];
  recipients: string[];
  send: (message: { to: string[]; subject: string; text: string }) => Promise<void>;
  now?: number;
}): Promise<string[]> => {
  if (input.recipients.length === 0) return [];
  const db = input.metadataStore.db;
  ensureTable(db);
  const sent: string[] = [];
  for (const email of input.emails) {
    const already = db.prepare(`SELECT 1 FROM energyiq_alert_emails WHERE project_id = ? AND alert_key = ?`)
      .get(input.projectId, email.key);
    if (already) continue;
    await input.send({ to: input.recipients, subject: email.subject, text: email.text });
    db.prepare(`INSERT OR IGNORE INTO energyiq_alert_emails (project_id, alert_key, sent_at) VALUES (?, ?, ?)`)
      .run(input.projectId, email.key, new Date(input.now ?? Date.now()).toISOString());
    sent.push(email.key);
  }
  return sent;
};

export type EnergyAlertEmailer = { start(): void; stop(): void; runOnce(): Promise<void> };

/** Hourly: each published site with a live connection is checked and emailed about anything new. */
export const createEnergyAlertEmailer = (input: {
  metadataStore: MetadataStore;
  env?: NodeJS.ProcessEnv;
  readMeters?: (projectId: string) => Promise<MeterHealthRow[]>;
  send?: (message: { to: string[]; subject: string; text: string }) => Promise<void>;
}): EnergyAlertEmailer => {
  const env = input.env ?? process.env;
  const config = loadPasswordAuthConfig(env);
  const delivery = input.send ? undefined : createMailDelivery(env);
  const send = input.send ?? (delivery && delivery.mode !== "off" ? delivery.send : undefined);
  const readMeters = input.readMeters ?? ((projectId: string) => readProjectMeterHealth(input.metadataStore, projectId));
  const job = defineBackgroundJob("alert-email", { staleAfterMs: 4 * CHECK_INTERVAL_MS });
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  const runOnce = (): Promise<void> => {
    running ??= (async () => {
      if (!send) return;
      job.heartbeat();
      for (const projectId of alertProjectIds(input.metadataStore, env)) {
        try {
          const emails = collectSiteAlertEmails({
            metadataStore: input.metadataStore,
            projectId,
            meters: await readMeters(projectId),
            ...liveForAlerts(input.metadataStore, projectId),
            publicBaseUrl: config.publicBaseUrl,
          });
          const sent = await sendPendingAlertEmails({
            metadataStore: input.metadataStore,
            projectId,
            emails,
            recipients: alertRecipients(input.metadataStore, projectId),
            send,
          });
          for (const key of sent) log.info("sent", { project_id: projectId, alert: key.split(":")[0] });
          job.succeeded(projectId);
        } catch (error) {
          log.error("failed", { project_id: projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
          job.failed(error, projectId);
        }
      }
    })().finally(() => {
      // Cleared here, not inside the pass: a pass with nothing to await finishes before `running` is
      // assigned, so clearing it inside would leave the finished pass in place and skip every later run.
      running = undefined;
    });
    return running;
  };
  return {
    start() {
      if (timer || env.ENERGYIQ_ALERT_EMAILS_ENABLED?.trim() !== "true") return;
      if (!send) {
        log.warn("disabled: SMTP is not configured");
        return;
      }
      job.start();
      timer = setInterval(() => void runOnce(), CHECK_INTERVAL_MS);
      timer.unref();
      void runOnce();
    },
    stop() {
      if (timer) job.stop();
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    runOnce,
  };
};

const liveForAlerts = (metadataStore: MetadataStore, projectId: string) => {
  const live = readLiveSiteReadings({ metadataStore, projectId });
  return {
    offline: live.offline,
    live: { ...(live.powerKw === undefined ? {} : { powerKw: live.powerKw }), ...(live.readAt ? { readAt: live.readAt } : {}) },
    peak: metadataStore.energyIq.targets.getTargets(projectId).peak,
  };
};

const alertProjectIds = (metadataStore: MetadataStore, env: NodeJS.ProcessEnv): string[] => {
  const ids = new Set(metadataStore.energyIq.liveConnectors.listSyncEnabled().map((connection) => connection.project_id));
  const configured = env.ENERGYIQ_TUYA_CONNECTOR_PROJECT_ID?.trim();
  if (configured && env.ENERGYIQ_TUYA_SYNC_ENABLED?.trim() === "true") ids.add(configured);
  return [...ids].sort();
};

/** Each meter's latest reading and whether the live check finds it idle, as the meter health page has them. */
export const readProjectMeterHealth = async (metadataStore: MetadataStore, projectId: string): Promise<MeterHealthRow[]> => {
  const project = metadataStore.energyIq.getProject(projectId);
  return withEnergyProjectPublicationReadLock({ metadataStore, workspaceId: project.workspace_id, projectId }, async () => {
    const snapshot = metadataStore.energyIq.findCurrentDataSnapshot(projectId);
    const hierarchyRevisionId = project.hierarchy_revision_id;
    if (!snapshot || !hierarchyRevisionId) return [];
    const meterPoints = resolveEnergyPublishedMeterPoints({ metadataStore, projectId, hierarchyRevisionId, resource: "electricity" });
    const health = await readEnergyMeterDataHealth({
      metadataStore,
      workspaceId: project.workspace_id,
      projectId,
      dataSnapshotId: snapshot.id,
      resource: "electricity",
      meterPoints,
    });
    const revision = metadataStore.energyIq.projectSetup.listHierarchyRevisions(projectId).find((candidate) => candidate.id === hierarchyRevisionId);
    const rows = revision ? (JSON.parse(revision.snapshot_json) as { meter_mapping?: { rows?: Array<{ id: string; display_name?: string; presentation?: { device_name?: string; short_name?: string } }> } }).meter_mapping?.rows ?? [] : [];
    const names = new Map(rows.map((row) => [row.id, row.presentation?.short_name?.trim() || row.presentation?.device_name || row.display_name || row.id]));
    const idle = readIdleWhenQuietMeters({ metadataStore, projectId });
    return health.map((meter) => ({
      meterPointId: meter.meterPointId,
      name: names.get(meter.meterPointId) ?? meter.sourceLabel,
      status: meter.status,
      ...(meter.coverageTo ?? meter.readingTo ? { lastReadingAt: meter.coverageTo ?? meter.readingTo } : {}),
      ...(idle.has(meter.meterPointId) ? { idleWhenQuiet: true } : {}),
    }));
  });
};

const formatTime = (iso: string): string =>
  new Date(iso).toLocaleString("en-SG", { timeZone: "Asia/Singapore", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

const ensureTable = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS energyiq_alert_emails (
      project_id TEXT NOT NULL,
      alert_key TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      PRIMARY KEY (project_id, alert_key)
    )
  `);
};
