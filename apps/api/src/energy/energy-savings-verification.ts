/**
 * Proof of savings on the server: each change recorded on site (Facility → Savings) with its verified saving.
 *
 * The method lives in @datafoundry/site-report (verified-savings.ts) and is pure. This file only feeds it:
 * - the readings, from one explorer analysis of the whole site over the stretch the changes need (the 4 weeks before
 *   the oldest change to yesterday), with hourly series for the meters the changes affect. That is the same resolver
 *   and the same mapping (assembleAnalysisData) the Analysis page and the scheduled reports use, so a day is complete
 *   here exactly when it is complete there;
 * - the price: the counted days' expected and measured use, hour by hour, through the site's own published tariff
 *   (peak and off-peak, public holidays off-peak, more than one rate over time), with the tax added where the rate is
 *   published before tax, as the energy review does;
 * - the baseline kept from an earlier look, so a saving still shows once the readings before the change have passed
 *   the client's reading retention. A baseline worked out afresh from more days replaces it.
 *
 * Worked out when someone asks (the Savings page, the advisor), never in the nightly update. A
 * result is kept for a few minutes per site, published readings and recorded changes, so opening a change after the
 * list costs nothing. Device ids never leave the server: only meter ids and names, as the published information has.
 */
import type { EnergyIqSavingsCheckRecord, MetadataStore } from "@datafoundry/metadata";
import type { LocalDataGateway } from "@datafoundry/data-gateway";
import {
  assembleAnalysisData,
  overlappingChanges,
  shiftScopeDate,
  verifySaving,
  type AnalysisData,
  type SavingsBaseline,
  type VerifiedSavingHours,
  type VerifiedSavingPrice,
  type VerifiedSavingReport,
} from "@datafoundry/site-report";
import { readProjectMeterHealth } from "./energy-alert-emails.js";
import { executeEnergyScopeAnalysisWithLatestAvailable } from "./energy-analysis.js";
import { localDayStartMs } from "./energy-data-availability.js";
import { idleThroughPeriodEnd } from "./energy-idle-meters.js";
import { localDate } from "./energy-portfolio.js";
import { readEnergyProjectInformation } from "./energy-project-information.js";
import { resolvePublishedEnergyQueryContext } from "./project-analysis-resolver.js";
import type { EnergyQueryContext } from "./energy-query-context.js";

/** How far back the readings are loaded at most: a year after the change plus its 4-week baseline, and some spare. */
const MAX_WINDOW_DAYS = 430;
const CACHE_LIMIT = 24;
const CACHE_TTL_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;

export type VerifiedSavingsRead = {
  projectId: string;
  /** The last day of readings looked at; null when the site has no readings in the stretch at all. */
  lastDate: string | null;
  savings: VerifiedSavingReport[];
};

type CacheEntry = { at: number; value: VerifiedSavingsRead };
const cache = new Map<string, CacheEntry>();

/** Forget every kept result (tests, and after a change is recorded, edited or removed). */
export const clearVerifiedSavingsCache = (projectId?: string): void => {
  if (!projectId) { cache.clear(); return; }
  for (const key of [...cache.keys()]) if (key.startsWith(`${projectId}\u0000`)) cache.delete(key);
};

/**
 * Every change recorded for the site with its verified saving, newest change first. The caller has already checked
 * that the person may read the site's reports.
 */
export async function readVerifiedSavings(input: {
  metadataStore: MetadataStore;
  dataGateway: LocalDataGateway;
  workspaceId: string;
  projectId: string;
  userId: string;
  now?: Date;
}): Promise<VerifiedSavingsRead> {
  const { metadataStore, projectId } = input;
  const store = metadataStore.energyIq.targets;
  const checks = store.listSavingsChecks(projectId);
  if (!checks.length) return { projectId, lastDate: null, savings: [] };
  const project = metadataStore.energyIq.getProject(projectId);
  const now = input.now ?? new Date();
  const information = readEnergyProjectInformation(metadataStore, input.userId, input.workspaceId, projectId);
  const timezone = information.timezone || project.timezone || "Asia/Singapore";
  const yesterday = shiftScopeDate(localDate(now, timezone), -1);
  const earliest = checks.reduce((first, check) => check.changeDate < first ? check.changeDate : first, checks[0]!.changeDate);
  const floor = shiftScopeDate(yesterday, -MAX_WINDOW_DAYS);
  const wanted = shiftScopeDate(earliest, -28);
  const from = wanted < floor ? floor : wanted;
  const to = yesterday;

  // Meters measured on their own: every meter a change lists, and the meters marked not in use (the site's total
  // takes their minutes back out when it judges a day complete, which needs their own readings).
  const notInUse = (information.meters ?? []).filter(meter => meter.notInUse).map(meter => meter.id);
  const trendMeterIds = [...new Set([...checks.flatMap(check => check.meterIds), ...notInUse])].sort();

  const user = metadataStore.users.getById({ user_id: input.userId });
  // A site still being set up has no published readings to measure against.
  const context = from <= to && project.status === "published" ? resolvePublishedEnergyQueryContext({
    metadataStore, user, workspaceId: input.workspaceId,
    request: { projectId, scopeId: "project", resource: "electricity", period: "Custom", from, to },
  }).context : null;

  const key = [projectId, context?.dataSnapshotId ?? "", context?.tariffScheduleVersion ?? "", context?.businessCalendarVersion ?? "", from, to,
    // Not the kept baseline: keeping one changes no result (the readings it came from are still there).
    JSON.stringify(checks.map(check => [check.id, check.name, check.changeDate, check.meterIds, check.note ?? "", check.expectedKwhPerMonth ?? 0])),
    JSON.stringify([information.carbon, information.calendar?.version, information.tariff?.version, (information.meters ?? []).map(meter => [meter.id, meter.name, meter.notInUse ?? "", meter.occasionalUse ?? false])]),
  ].join("\u0000");
  const kept = cache.get(key);
  if (kept && now.getTime() - kept.at < CACHE_TTL_MS) return kept.value;

  let data: AnalysisData | null = null;
  if (context) {
    const analysis = await executeEnergyScopeAnalysisWithLatestAvailable({ metadataStore, dataGateway: input.dataGateway, userId: input.userId, profile: "explorer", context, trendMeterIds });
    const assembled = assembleAnalysisData({ projectId, project: analysis, spaces: [], spaceCurrent: [], previousProject: null, spacePrevious: [], history: null, information, actions: [] });
    // Meters quiet only because they used nothing are idle, not missing, as the reports judge them.
    const health = await readProjectMeterHealth(metadataStore, projectId).catch(() => null);
    const idle = health ? idleThroughPeriodEnd(health, localDayStartMs(shiftScopeDate(to, 1), timezone)) : [];
    data = idle.length ? { ...assembled, idleWhenQuiet: idle } : assembled;
  }
  const lastReading = data?.current.project.total?.cells.reduce((last, cell) => cell[0] > last ? cell[0] : last, "") || null;
  const lastDate = lastReading && lastReading < to ? lastReading : lastReading ? to : null;
  const price = context ? tariffPrice(metadataStore, context, timezone) : undefined;
  const names = new Map((information.meters ?? []).map(meter => [meter.id, meter.name]));
  const overlaps = overlappingChanges(checks.map(change), lastDate ?? to);
  const titles = new Map(checks.map(check => [check.id, check.name]));

  const savings = checks.map((check): VerifiedSavingReport => {
    const saved = check.baseline?.model as SavingsBaseline | undefined;
    const work = data
      ? verifySaving({ data, change: change(check), lastDate: lastDate ?? to, saved: saved ?? null, ...(check.baseline ? { savedAt: check.baseline.savedAt } : {}), ...(price ? { price } : {}) })
      : null;
    if (work?.baselineToSave) store.saveSavingsBaseline(check.id, { key: work.baselineToSave.key, savedAt: now.toISOString(), model: work.baselineToSave as unknown as Record<string, unknown> });
    const result = work?.result ?? {
      changeId: check.id, status: "no_baseline" as const, scope: check.meterIds.length ? "meters" as const : "site" as const, meterIds: check.meterIds, missingMeterIds: [],
      changeDate: check.changeDate, lastDate: to, baseline: null, after: { from: null, to: null, days: 0, missingDays: 0, unmatchedDays: 0, capped: false }, figures: null, days: [],
    };
    return {
      ...result,
      title: check.name,
      ...(check.note ? { note: check.note } : {}),
      ...(check.expectedKwhPerMonth ? { expectedKwhPerMonth: check.expectedKwhPerMonth } : {}),
      meters: result.meterIds.map(id => ({ id, name: names.get(id) ?? id })),
      overlaps: (overlaps.get(check.id) ?? []).map(id => ({ id, title: titles.get(id) ?? id })),
    };
  });

  const value = { projectId, lastDate, savings };
  cache.set(key, { at: now.getTime(), value });
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return value;
}

const change = (check: EnergyIqSavingsCheckRecord) => ({ id: check.id, title: check.name, date: check.changeDate, ...(check.note ? { note: check.note } : {}), meterIds: check.meterIds });

/**
 * Prices the counted days through the site's published tariff: once for the expected use and once for the measured
 * use, each hour as its own interval, so peak and off-peak hours and public holidays are priced as the bills are.
 * Null without a usable tariff for those dates.
 */
export function tariffPrice(metadataStore: MetadataStore, context: Pick<EnergyQueryContext, "projectId" | "scopeId" | "tariffScheduleVersion" | "businessCalendarVersion">, timezone: string): VerifiedSavingPrice {
  return (days: readonly VerifiedSavingHours[]) => {
    if (!days.length || !context.tariffScheduleVersion || !context.businessCalendarVersion) return null;
    const starts = new Map<string, number>();
    const startOf = (date: string) => { let start = starts.get(date); if (start === undefined) { start = localDayStartMs(date, timezone); starts.set(date, start); } return start; };
    const intervals = (pick: (day: VerifiedSavingHours) => number[]) => days.flatMap(day => pick(day).flatMap((kwh, hour) => kwh > 0 ? [{
      start: new Date(startOf(day.date) + hour * HOUR_MS).toISOString(),
      end_exclusive: new Date(startOf(day.date) + (hour + 1) * HOUR_MS).toISOString(),
      usage_kwh: kwh,
    }] : []));
    const period = { from: new Date(startOf(days[0]!.date)).toISOString(), to: new Date(startOf(shiftScopeDate(days.at(-1)!.date, 1))).toISOString() };
    const evaluate = (list: ReturnType<typeof intervals>) => {
      if (!list.length) return { cost: 0, currency: null as string | null, timeOfUse: false, taxIncluded: false, taxName: null as string | null };
      const tariff = metadataStore.energyIq.operationalPolicy.evaluateAnalysisPolicy({
        project_id: context.projectId, scope_id: context.scopeId, period, intervals: list,
        policy_source: { mode: "release-pinned", tariff_schedule_version: context.tariffScheduleVersion, business_calendar_version: context.businessCalendarVersion },
      }).tariff;
      if (tariff.status !== "available") return null;
      let cost = 0, taxIncluded = false, taxName: string | null = null;
      for (const allocation of tariff.allocations) {
        const addTax = allocation.rate_basis === "tax_exclusive" && allocation.tax && allocation.tax.rate_pct > 0;
        cost += allocation.cost * (addTax ? 1 + allocation.tax!.rate_pct / 100 : 1);
        if (addTax || allocation.rate_basis === "tax_inclusive") taxIncluded = true;
        taxName ??= allocation.tax?.name?.trim() || null;
      }
      return { cost, currency: tariff.currency, timeOfUse: tariff.allocations.some(allocation => allocation.period !== undefined), taxIncluded, taxName };
    };
    try {
      const expected = evaluate(intervals(day => day.expected));
      const measured = evaluate(intervals(day => day.measured.map(kwh => Math.max(0, kwh))));
      if (!expected || !measured) return null;
      const currency = expected.currency ?? measured.currency;
      if (!currency || (expected.currency && measured.currency && expected.currency !== measured.currency)) return null;
      return {
        currency, expectedCost: expected.cost, measuredCost: measured.cost,
        taxIncluded: expected.taxIncluded || measured.taxIncluded, taxName: expected.taxName ?? measured.taxName,
        timeOfUse: expected.timeOfUse || measured.timeOfUse,
      };
    } catch {
      return null;
    }
  };
}
