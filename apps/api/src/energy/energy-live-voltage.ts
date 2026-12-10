/**
 * Each live meter's voltage. The 15-minute live check (energy-live-readings.ts) asks Tuya for it in the same request as
 * the meter's energy (tuya-openapi-client.ts), so it costs no extra call. Two things are kept (packages/metadata
 * energyiq-live-meter-store.ts): the latest value per phase, shown beside the meter on Live connection, and each
 * check's lowest phase for six hours, which is what the low-voltage alert (energy-voltage-alerts.ts) judges. Nothing
 * here is published, and nothing older than six hours is kept.
 *
 * What counts. A three-phase meter's voltage is its lowest phase that has supply: a phase under 50 V is taken as not
 * wired (a three-phase meter on a single-phase supply reads 0 V there), not as a low voltage. A meter Tuya reports offline
 * gives no voltage at that check, whatever value the cloud still holds from before.
 */
import type { DatabaseSync } from "node:sqlite";
import { EnergyIqLiveMeterStore, type EnergyIqLiveVoltageSample } from "@datafoundry/metadata";

import type { TuyaVoltageReading } from "./tuya-openapi-client.js";

/** Each check's lowest phase is kept this long: the longest a site's alert can wait (3 hours) and the checks before it. */
export const VOLTAGE_SAMPLE_KEEP_MS = 6 * 3_600_000;
/** A phase below this has no supply (not wired, or switched off at the board): it is left out rather than called low. */
export const PHASE_SUPPLY_MIN_VOLTS = 50;
/** A voltage read longer ago than this is not shown as the meter's voltage now, and a spell cannot be judged on it. */
export const VOLTAGE_FRESH_MS = 45 * 60_000;
/** Two checks further apart than this (the live check stopped in between) do not make one spell. */
const VOLTAGE_GAP_MS = 40 * 60_000;

export type VoltageSettings = { lowVolts: number; clearVolts: number; minutes: number };

/** The lowest phase with supply, and which phase it is (0 for A) on a three-phase meter; null with no phase supplied. */
export const lowestSuppliedPhase = (phases: ReadonlyArray<number | null>): { volts: number; phase?: number } | null => {
  let lowest: { volts: number; phase?: number } | null = null;
  for (const [index, volts] of phases.entries()) {
    if (volts === null || !Number.isFinite(volts) || volts < PHASE_SUPPLY_MIN_VOLTS) continue;
    if (!lowest || volts < lowest.volts) lowest = { volts, ...(phases.length === 3 ? { phase: index } : {}) };
  }
  return lowest;
};

/**
 * Keeps one live check's voltages: the latest value of each meter that gave one, and each meter's lowest phase at this
 * check (none when it was offline or gave no voltage, which breaks a spell). Clears checks older than six hours.
 */
export const recordLiveVoltages = (input: {
  db: DatabaseSync;
  projectId: string;
  polledAt: number;
  samples: ReadonlyArray<{ meterPointId: string; voltage?: TuyaVoltageReading; online?: boolean }>;
}): void => {
  const store = new EnergyIqLiveMeterStore(input.db);
  const polledAt = new Date(input.polledAt);
  // An offline meter's value is the one it sent before it went offline: not its voltage now.
  const readable = input.samples.filter((sample) => sample.voltage && sample.online !== false);
  store.recordVoltages(input.projectId, readable.map((sample) => ({
    meterPointId: sample.meterPointId,
    volts: sample.voltage!.phases,
    ...(sample.voltage!.reportedAt ? { reportedAt: sample.voltage!.reportedAt } : {}),
  })), polledAt);
  store.recordVoltageSamples(input.projectId, polledAt, input.samples.map((sample) => {
    const lowest = sample.voltage && sample.online !== false ? lowestSuppliedPhase(sample.voltage.phases) : null;
    return {
      meterPointId: sample.meterPointId,
      ...(sample.voltage?.reportedAt ? { reportedAt: sample.voltage.reportedAt } : {}),
      lowestVolts: lowest?.volts ?? null,
      ...(lowest?.phase !== undefined ? { lowestPhase: lowest.phase } : {}),
      ...(sample.online !== undefined ? { online: sample.online } : {}),
    };
  }), new Date(input.polledAt - VOLTAGE_SAMPLE_KEEP_MS));
};

export type LatestVoltage = { volts: Array<number | null>; readAt: string; reportedAt?: string };

/** Each meter's voltage as read within the last 45 minutes; meters with nothing that recent are left out. */
export const readLatestVoltages = (input: { db: DatabaseSync; projectId: string; now?: number }): Map<string, LatestVoltage> => {
  const now = input.now ?? Date.now();
  return new Map(new EnergyIqLiveMeterStore(input.db).listVoltages(input.projectId)
    .filter((row) => now - Date.parse(row.readAt) <= VOLTAGE_FRESH_MS)
    .map((row) => [row.meterPointId, { volts: row.volts, readAt: row.readAt, ...(row.reportedAt ? { reportedAt: row.reportedAt } : {}) }]));
};

export type LowVoltageSpell = {
  /** When the meter sent its first low value of the spell. */
  since: string;
  lowestVolts: number;
  /** The phase that was lowest, 0 for A; absent on a single-phase meter. */
  lowestPhase?: number;
  /** Live checks in a row that found it low. */
  checks: number;
};

const isLow = (sample: EnergyIqLiveVoltageSample, lowVolts: number): boolean =>
  sample.online !== false && sample.lowestVolts !== null && sample.lowestVolts < lowVolts;

/**
 * When the meter sent a check's value: the time Tuya holds for it, but never after the check that read it, nor before the
 * check before it (the value was not there yet), nor more than one gap before it (a value unchanged for days).
 */
const sentAt = (sample: EnergyIqLiveVoltageSample, before: EnergyIqLiveVoltageSample | undefined): number => {
  const polled = Date.parse(sample.polledAt);
  const reported = sample.reportedAt ? Date.parse(sample.reportedAt) : Number.NaN;
  const floor = Math.max(polled - VOLTAGE_GAP_MS, before ? Date.parse(before.polledAt) : Number.NEGATIVE_INFINITY);
  return Number.isFinite(reported) ? Math.min(polled, Math.max(floor, reported)) : polled;
};

/**
 * The low spell a meter is in now, if it has lasted long enough to be an alert: its latest checks in a row (none missing,
 * none offline, the newest within 45 minutes) each found its lowest supplied phase below `lowVolts`, there are at least
 * two of them, and from when the first low value was sent to the latest check is at least `minutes`. One low check is
 * never enough, however long ago the meter sent it: a single reading may be a dip.
 */
export function lowVoltageSpell(samples: readonly EnergyIqLiveVoltageSample[], settings: Pick<VoltageSettings, "lowVolts" | "minutes">, nowMs: number): LowVoltageSpell | undefined {
  const last = samples.at(-1);
  if (!last || nowMs - Date.parse(last.polledAt) > VOLTAGE_FRESH_MS || !isLow(last, settings.lowVolts)) return undefined;
  let start = samples.length - 1;
  while (start > 0 && isLow(samples[start - 1]!, settings.lowVolts)
    && Date.parse(samples[start]!.polledAt) - Date.parse(samples[start - 1]!.polledAt) <= VOLTAGE_GAP_MS) start -= 1;
  const run = samples.slice(start);
  const since = sentAt(run[0]!, samples[start - 1]);
  if (run.length < 2 || Date.parse(last.polledAt) - since < settings.minutes * 60_000) return undefined;
  const lowest = run.reduce((best, sample) => (sample.lowestVolts! < best.lowestVolts! ? sample : best), run[0]!);
  return {
    since: new Date(since).toISOString(),
    lowestVolts: lowest.lowestVolts!,
    ...(lowest.lowestPhase !== undefined ? { lowestPhase: lowest.lowestPhase } : {}),
    checks: run.length,
  };
}

/**
 * When the meter's voltage came back to normal, if it is now: its latest check (within 45 minutes, online) found every
 * supplied phase at or above `clearVolts`. The time is when it first sent such a value in that run of checks.
 */
export function voltageBackAt(samples: readonly EnergyIqLiveVoltageSample[], clearVolts: number, nowMs: number): string | undefined {
  const normal = (sample: EnergyIqLiveVoltageSample) => sample.online !== false && sample.lowestVolts !== null && sample.lowestVolts >= clearVolts;
  const last = samples.at(-1);
  if (!last || nowMs - Date.parse(last.polledAt) > VOLTAGE_FRESH_MS || !normal(last)) return undefined;
  let start = samples.length - 1;
  while (start > 0 && normal(samples[start - 1]!)) start -= 1;
  return new Date(sentAt(samples[start]!, samples[start - 1])).toISOString();
}

/** Whether the meter gave any voltage in the six hours kept. */
export const gaveVoltageRecently = (samples: readonly EnergyIqLiveVoltageSample[] | undefined): boolean =>
  (samples ?? []).some((sample) => sample.lowestVolts !== null);

/** "A", "B" or "C". */
export const phaseName = (phase: number | undefined): string | undefined => (phase === undefined ? undefined : ["A", "B", "C"][phase]);
