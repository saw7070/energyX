import type { DatabaseSync } from "node:sqlite";
import type { EnergyIqProjectSetupDocument, MetadataStore } from "@datafoundry/metadata";

import { defineBackgroundJob } from "../observability/background-jobs.js";
import { logger } from "../observability/logger.js";
import { recordLiveSamples } from "./energy-live-samples.js";
import { resolveEnergyTuyaProjectConnector, type EnergyTuyaProjectConnector } from "./energy-tuya-connector.js";
import { readOfflineMeters, recordDeviceStatus } from "./energy-live-status.js";
import { recordLiveVoltages } from "./energy-live-voltage.js";
import { refreshGatewayLinks, type GatewayListDevice } from "./energy-meter-gateways.js";
import type { TuyaDeviceBinding, TuyaLatestEnergyReading } from "./tuya-openapi-client.js";

/**
 * Live readings: every 15 minutes each connected site's meters are read for their current cumulative energy. Two
 * readings give the average power in between; the first reading of the local day gives energy used today so far.
 * Nothing here is published: the daily update stays the official record, and these readings only show what is
 * happening now. Each meter keeps only its latest two readings and the first reading of the day; each value is also
 * kept for a day with the time the meter sent it, for the alerts within the hour (energy-live-hour-alerts.ts), which
 * run after each site's check from what it already read. The same request gives each meter's voltage
 * (energy-live-voltage.ts, for the low-voltage alert), and the device list read for which meters are online also says
 * which gateway each meter is behind (energy-meter-gateways.ts, refreshed about once a day).
 */
export const LIVE_READING_INTERVAL_MS = 15 * 60_000;
/** A meter whose last reading is older than this is not "live"; Overview says so instead of showing old power. */
const LIVE_STALE_MS = 45 * 60_000;
/** Power is only worked out across a gap that is neither a duplicate read nor a long outage. */
const POWER_MIN_GAP_MS = 5 * 60_000;
const POWER_MAX_GAP_MS = 60 * 60_000;

const log = logger.child({ component: "live-readings" });

export type LiveMeterReading = {
  meterPointId: string;
  name: string;
  /** When the meter's latest energy value was read. */
  readAt: string;
  energyKwh: number;
  /** Average power since the previous reading; absent until there are two readings close enough together. */
  powerKw?: number;
  /** Energy since the first reading of today (site's local day). */
  todayKwh?: number;
  stale: boolean;
};

export type LiveSiteReadings = {
  /** False when the site has no live connection, so there is nothing to poll. */
  connected: boolean;
  /** Latest reading time across the site's meters. */
  readAt?: string;
  /** Sum over the site's main (official) meters, when every one of them has a current value. */
  powerKw?: number;
  todayKwh?: number;
  officialMeterCount: number;
  /** Official meters with a current (not stale) power value. */
  reportingMeterCount: number;
  meters: LiveMeterReading[];
  /** Meters Tuya has reported offline for half an hour or more, longest first; meters not in use or used now and then are left out. */
  offline: Array<{ meterPointId: string; name: string; since: string }>;
  intervalMinutes: number;
};

type StoredRow = {
  meter_point_id: string;
  local_date: string;
  day_first_energy_kwh: number;
  prev_energy_kwh: number | null;
  prev_at: string | null;
  last_energy_kwh: number;
  last_at: string;
};

export const recordLiveReadings = (input: {
  db: DatabaseSync;
  projectId: string;
  timezone: string;
  readAt: number;
  readings: Array<{ meterPointId: string; energyKwh: number }>;
}): void => {
  ensureTable(input.db);
  const localDate = localDateOf(input.readAt, input.timezone);
  const readAtIso = new Date(input.readAt).toISOString();
  const select = input.db.prepare(`SELECT * FROM energyiq_live_readings WHERE project_id = ? AND meter_point_id = ?`);
  const upsert = input.db.prepare(`
    INSERT INTO energyiq_live_readings
      (project_id, meter_point_id, local_date, day_first_energy_kwh, prev_energy_kwh, prev_at, last_energy_kwh, last_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (project_id, meter_point_id) DO UPDATE SET
      local_date = excluded.local_date,
      day_first_energy_kwh = excluded.day_first_energy_kwh,
      prev_energy_kwh = excluded.prev_energy_kwh,
      prev_at = excluded.prev_at,
      last_energy_kwh = excluded.last_energy_kwh,
      last_at = excluded.last_at
  `);
  for (const reading of input.readings) {
    if (!Number.isFinite(reading.energyKwh) || reading.energyKwh < 0) continue;
    const previous = select.get(input.projectId, reading.meterPointId) as StoredRow | undefined;
    if (previous && Date.parse(previous.last_at) >= input.readAt) continue;
    // A meter that was replaced or reset counts from zero again; start its day and its power afresh.
    const reset = previous !== undefined && reading.energyKwh < previous.last_energy_kwh;
    const sameDay = previous?.local_date === localDate && !reset;
    // On a new day, the last reading before midnight is the better start when it is recent: today then includes
    // the first minutes after midnight instead of losing them.
    const dayFirst = sameDay
      ? previous!.day_first_energy_kwh
      : previous && !reset && input.readAt - Date.parse(previous.last_at) <= LIVE_READING_INTERVAL_MS * 2
        ? previous.last_energy_kwh
        : reading.energyKwh;
    upsert.run(
      input.projectId,
      reading.meterPointId,
      localDate,
      dayFirst,
      previous && !reset ? previous.last_energy_kwh : null,
      previous && !reset ? previous.last_at : null,
      reading.energyKwh,
      readAtIso,
    );
  }
};

export const readLiveSiteReadings = (input: {
  metadataStore: MetadataStore;
  projectId: string;
  now?: number;
}): LiveSiteReadings => {
  const now = input.now ?? Date.now();
  const { document, timezone, names, notInUse, occasional, offWithLights } = livePublishedMeters(input.metadataStore, input.projectId);
  const official = officialProjectMeterIds(document);
  ensureTable(input.metadataStore.db);
  const stored = input.metadataStore.db
    .prepare(`SELECT * FROM energyiq_live_readings WHERE project_id = ? ORDER BY meter_point_id`)
    .all(input.projectId) as StoredRow[];
  const today = localDateOf(now, timezone);
  const meters = stored.filter((row) => names.has(row.meter_point_id)).map((row): LiveMeterReading => {
    const lastAt = Date.parse(row.last_at);
    const gap = row.prev_at ? lastAt - Date.parse(row.prev_at) : 0;
    const stale = now - lastAt > LIVE_STALE_MS;
    const powerKw = row.prev_energy_kwh !== null && gap >= POWER_MIN_GAP_MS && gap <= POWER_MAX_GAP_MS
      ? round((row.last_energy_kwh - row.prev_energy_kwh) / (gap / 3_600_000))
      : undefined;
    return {
      meterPointId: row.meter_point_id,
      name: names.get(row.meter_point_id)!,
      readAt: row.last_at,
      energyKwh: row.last_energy_kwh,
      ...(powerKw !== undefined ? { powerKw } : {}),
      ...(row.local_date === today ? { todayKwh: round(row.last_energy_kwh - row.day_first_energy_kwh) } : {}),
      stale,
    };
  });
  const officialMeters = meters.filter((meter) => official.has(meter.meterPointId));
  const reporting = officialMeters.filter((meter) => !meter.stale && meter.powerKw !== undefined);
  const complete = official.size > 0 && reporting.length === official.size;
  const todayComplete = official.size > 0
    && officialMeters.filter((meter) => !meter.stale && meter.todayKwh !== undefined).length === official.size;
  const readAt = meters.map((meter) => meter.readAt).sort().at(-1);
  return {
    connected: hasLiveSource(input.metadataStore, input.projectId),
    ...(readAt ? { readAt } : {}),
    ...(complete ? { powerKw: round(reporting.reduce((sum, meter) => sum + meter.powerKw!, 0)) } : {}),
    ...(todayComplete ? { todayKwh: round(officialMeters.reduce((sum, meter) => sum + meter.todayKwh!, 0)) } : {}),
    officialMeterCount: official.size,
    reportingMeterCount: reporting.length,
    meters,
    offline: readOfflineMeters({ db: input.metadataStore.db, projectId: input.projectId, now, offWithLights })
      .filter((meter) => names.has(meter.meterPointId) && !notInUse.has(meter.meterPointId) && !occasional.has(meter.meterPointId))
      .map((meter) => ({ meterPointId: meter.meterPointId, name: names.get(meter.meterPointId)!, since: meter.offlineSince })),
    intervalMinutes: LIVE_READING_INTERVAL_MS / 60_000,
  };
};

/**
 * The site's published electricity meters as the live views name them: the name people gave each meter, as everywhere
 * else in the app (the panel label is the fallback), and the meters whose silence is expected.
 */
export const livePublishedMeters = (metadataStore: MetadataStore, projectId: string): {
  document: EnergyIqProjectSetupDocument | undefined;
  timezone: string;
  names: Map<string, string>;
  notInUse: Set<string>;
  occasional: Set<string>;
  offWithLights: Set<string>;
} => {
  const project = metadataStore.energyIq.getProject(projectId);
  const document = publishedDocument(metadataStore, projectId, project.hierarchy_revision_id);
  const rows = document?.meter_mapping?.rows.filter((row) => row.resource === "electricity") ?? [];
  return {
    document,
    timezone: document?.project.timezone ?? "Asia/Singapore",
    names: new Map(rows.map((row) => [row.id, row.presentation?.short_name?.trim() || row.presentation?.device_name?.trim() || row.presentation?.circuit_name?.trim() || row.display_name])),
    notInUse: new Set(rows.filter((row) => row.presentation?.not_in_use).map((row) => row.id)),
    // Used now and then (presentation.occasional_use): quiet, even offline, between uses is normal, so never an alert.
    occasional: new Set(rows.filter((row) => row.presentation?.occasional_use === "true").map((row) => row.id)),
    offWithLights: new Set(rows.filter((row) => row.presentation?.off_with_lights).map((row) => row.id)),
  };
};

/** Read one connected site's meters now and store the values. Meters that fail are skipped, not zeroed. */
export const pollLiveReadings = async (input: {
  metadataStore: MetadataStore;
  connector: EnergyTuyaProjectConnector;
  readLatestEnergy: (input: { devices: TuyaDeviceBinding[]; credentials?: EnergyTuyaProjectConnector["credentials"]; signal?: AbortSignal }) => Promise<TuyaLatestEnergyReading[]>;
  /**
   * The account's devices with whether each is online now, for the offline alert; with Tuya's `sub` flag (and gateway,
   * when the list names it) for which gateway each meter is behind.
   */
  listDevices?: (input: { credentials?: EnergyTuyaProjectConnector["credentials"]; signal?: AbortSignal }) => Promise<GatewayListDevice[]>;
  /** A gateway's sub-devices, asked about once a day to link each meter to its gateway (energy-meter-gateways.ts). */
  listSubDevices?: (input: { gatewayId: string; credentials?: EnergyTuyaProjectConnector["credentials"]; signal?: AbortSignal }) => Promise<string[]>;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<{ read: number; failed: number }> => {
  const now = input.now ?? Date.now;
  const latest = await input.readLatestEnergy({
    devices: [...input.connector.devices],
    ...(input.connector.credentials ? { credentials: input.connector.credentials } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const meterByLabel = new Map(input.connector.meterPoints.map((meter) => [meter.sourceLabel, meter.meterPointId]));
  const readings = latest.flatMap((reading) => {
    const meterPointId = meterByLabel.get(reading.sourceLabel);
    return meterPointId && reading.energyKwh !== undefined ? [{ meterPointId, energyKwh: reading.energyKwh }] : [];
  });
  const readAt = now();
  recordLiveReadings({
    db: input.metadataStore.db,
    projectId: input.connector.projectId,
    timezone: input.connector.publishedDocument.project.timezone,
    readAt,
    readings,
  });
  let online: Map<string, boolean> | undefined;
  let devices: GatewayListDevice[] | undefined;
  if (input.listDevices) {
    // A failed status check must not cost the power readings above; the next poll tries again.
    try {
      devices = await input.listDevices({
        ...(input.connector.credentials ? { credentials: input.connector.credentials } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      online = new Map(devices.map((device) => [device.id, device.online]));
      const status = online;
      recordDeviceStatus({
        db: input.metadataStore.db,
        projectId: input.connector.projectId,
        checkedAt: readAt,
        statuses: input.connector.devices.flatMap((binding) => {
          const meterPointId = meterByLabel.get(binding.sourceLabel);
          const isOnline = status.get(binding.deviceId);
          return meterPointId && isOnline !== undefined ? [{ meterPointId, online: isOnline }] : [];
        }),
      });
    } catch (error) {
      log.warn("status check failed", { project_id: input.connector.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    }
  }
  // Each value with the time the meter sent it, and whether it was online, for the alerts within the hour. Never at
  // the cost of the readings above.
  try {
    const byLabel = new Map(latest.map((reading) => [reading.sourceLabel, reading]));
    recordLiveSamples({
      db: input.metadataStore.db,
      projectId: input.connector.projectId,
      polledAt: readAt,
      samples: input.connector.devices.flatMap((binding) => {
        const meterPointId = meterByLabel.get(binding.sourceLabel);
        if (!meterPointId) return [];
        const reading = byLabel.get(binding.sourceLabel);
        const reportedAt = reading?.reportedAt ? Date.parse(reading.reportedAt) : Number.NaN;
        const isOnline = online?.get(binding.deviceId);
        return [{
          meterPointId,
          energyKwh: reading?.energyKwh ?? null,
          ...(Number.isFinite(reportedAt) ? { reportedAt } : {}),
          ...(isOnline !== undefined ? { online: isOnline } : {}),
        }];
      }),
    });
  } catch (error) {
    log.warn("samples not kept", { project_id: input.connector.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
  }
  // Each meter's voltage from the same read, for the low-voltage alert. Never at the cost of the readings above.
  try {
    const byLabel = new Map(latest.map((reading) => [reading.sourceLabel, reading]));
    recordLiveVoltages({
      db: input.metadataStore.db,
      projectId: input.connector.projectId,
      polledAt: readAt,
      samples: input.connector.devices.flatMap((binding) => {
        const meterPointId = meterByLabel.get(binding.sourceLabel);
        if (!meterPointId) return [];
        const voltage = byLabel.get(binding.sourceLabel)?.voltage;
        const isOnline = online?.get(binding.deviceId);
        return [{ meterPointId, ...(voltage ? { voltage } : {}), ...(isOnline !== undefined ? { online: isOnline } : {}) }];
      }),
    });
  } catch (error) {
    log.warn("voltage not kept", { project_id: input.connector.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
  }
  // Which gateway each meter is behind, from the device list just read: about once a day, a few calls at most.
  if (devices) {
    try {
      const listSubDevices = input.listSubDevices;
      await refreshGatewayLinks({
        db: input.metadataStore.db,
        projectId: input.connector.projectId,
        bindings: input.connector.devices.flatMap((binding) => {
          const meterPointId = meterByLabel.get(binding.sourceLabel);
          return meterPointId ? [{ meterPointId, deviceId: binding.deviceId }] : [];
        }),
        devices,
        ...(listSubDevices ? {
          listSubDevices: (gatewayId: string) => listSubDevices({
            gatewayId,
            ...(input.connector.credentials ? { credentials: input.connector.credentials } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          }),
        } : {}),
        now: readAt,
      });
    } catch (error) {
      log.warn("gateway links not kept", { project_id: input.connector.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    }
  }
  return { read: readings.length, failed: latest.length - readings.length };
};

export type EnergyLiveReadingsPoller = {
  start(): void;
  stop(): Promise<void>;
  /** Read every connected site once; the timer calls it every 15 minutes. */
  pollAll(): Promise<void>;
};

/**
 * Every 15 minutes, read each site that has a live connection: the sites connected in the app, and the one the
 * server's own Tuya settings name. Sites are read one after another so a large site never competes with a small one.
 */
export const createEnergyLiveReadingsPoller = (input: {
  metadataStore: MetadataStore;
  readLatestEnergy: Parameters<typeof pollLiveReadings>[0]["readLatestEnergy"];
  listDevices?: Parameters<typeof pollLiveReadings>[0]["listDevices"];
  listSubDevices?: Parameters<typeof pollLiveReadings>[0]["listSubDevices"];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  intervalMs?: number;
  /** After a site was read: the alerts within the hour (energy-live-hour-alerts.ts). Its failures never stop the poll. */
  afterPoll?: (projectId: string) => Promise<unknown>;
}): EnergyLiveReadingsPoller => {
  const env = input.env ?? process.env;
  const intervalMs = input.intervalMs ?? LIVE_READING_INTERVAL_MS;
  // Four missed polls is a stall; one site's failure is reported against that site.
  const job = defineBackgroundJob("live-readings", { staleAfterMs: Math.max(4 * intervalMs, 60 * 60_000) });
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let controller: AbortController | undefined;
  const pollAll = (): Promise<void> => {
    running ??= (async () => {
      controller = new AbortController();
      job.heartbeat();
      try {
        for (const projectId of liveProjectIds(input.metadataStore, env)) {
          if (controller.signal.aborted) return;
          job.heartbeat();
          try {
            const connector = resolveEnergyTuyaProjectConnector({ metadataStore: input.metadataStore, projectId, env });
            const result = await pollLiveReadings({
              metadataStore: input.metadataStore,
              connector,
              readLatestEnergy: input.readLatestEnergy,
              ...(input.listDevices ? { listDevices: input.listDevices } : {}),
              ...(input.listSubDevices ? { listSubDevices: input.listSubDevices } : {}),
              ...(input.now ? { now: input.now } : {}),
              signal: controller.signal,
            });
            // Some meters not answering is the meters' problem, shown on Overview; the poll itself worked.
            if (result.failed > 0) log.warn("partial", { project_id: projectId, read: result.read, failed: result.failed });
            job.succeeded(projectId);
          } catch (error) {
            log.error("failed", { project_id: projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
            if (!controller.signal.aborted) job.failed(error, projectId);
            continue;
          }
          if (input.afterPoll && !controller.signal.aborted) {
            try {
              await input.afterPoll(projectId);
            } catch (error) {
              log.warn("after-poll failed", { project_id: projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
            }
          }
        }
      } finally {
        controller = undefined;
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
      if (timer) return;
      job.start();
      void pollAll();
      timer = setInterval(() => void pollAll(), intervalMs);
      timer.unref();
    },
    async stop() {
      if (timer) job.stop();
      if (timer) clearInterval(timer);
      timer = undefined;
      controller?.abort();
      if (running) await running;
    },
    pollAll,
  };
};

const liveProjectIds = (metadataStore: MetadataStore, env: NodeJS.ProcessEnv): string[] => {
  const ids = new Set(metadataStore.energyIq.liveConnectors.listSyncEnabled().map((connection) => connection.project_id));
  const configured = env.ENERGYIQ_TUYA_CONNECTOR_PROJECT_ID?.trim();
  if (configured && env.ENERGYIQ_TUYA_DEVICE_BINDINGS_JSON?.trim()) ids.add(configured);
  return [...ids].sort();
};

const hasLiveSource = (metadataStore: MetadataStore, projectId: string): boolean =>
  Boolean(metadataStore.energyIq.liveConnectors.find(projectId))
  || (process.env.ENERGYIQ_TUYA_CONNECTOR_PROJECT_ID?.trim() === projectId && Boolean(process.env.ENERGYIQ_TUYA_DEVICE_BINDINGS_JSON?.trim()));

const publishedDocument = (
  metadataStore: MetadataStore,
  projectId: string,
  hierarchyRevisionId: string | null | undefined,
): EnergyIqProjectSetupDocument | undefined => {
  if (!hierarchyRevisionId) return undefined;
  const revision = metadataStore.energyIq.projectSetup.listHierarchyRevisions(projectId)
    .find((candidate) => candidate.id === hierarchyRevisionId);
  return revision ? JSON.parse(revision.snapshot_json) as EnergyIqProjectSetupDocument : undefined;
};

/** The meters whose sum is the site total: the published project-level official routes for electricity. */
const officialProjectMeterIds = (document: EnergyIqProjectSetupDocument | undefined): Set<string> =>
  new Set((document?.meter_mapping?.official_aggregation_routes ?? [])
    .filter((route) => route.scope_id === "project" && route.resource === "electricity")
    .flatMap((route) => route.meter_point_ids));

const localDateOf = (epochMs: number, timezone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(epochMs));

const round = (value: number): number => Math.round(value * 1_000) / 1_000;

const ensureTable = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS energyiq_live_readings (
      project_id TEXT NOT NULL,
      meter_point_id TEXT NOT NULL,
      local_date TEXT NOT NULL,
      day_first_energy_kwh REAL NOT NULL,
      prev_energy_kwh REAL,
      prev_at TEXT,
      last_energy_kwh REAL NOT NULL,
      last_at TEXT NOT NULL,
      PRIMARY KEY (project_id, meter_point_id)
    )
  `);
};
