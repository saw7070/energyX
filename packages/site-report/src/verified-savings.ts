/**
 * Proof of savings: how much a change made on site (Facility → Savings) has really saved, in the IPMVP style, kept
 * simple enough to explain to a building manager.
 *
 * The method, in one place, so the Savings page and the advisor say the same:
 * - The baseline is the SAVINGS_BASELINE_DAYS calendar days before the change. Days without complete readings are left
 *   out (and counted); it needs at least SAVINGS_MIN_BASELINE_DAYS complete days.
 * - From those days we learn the usual use for each kind of day (weekday, Saturday, Sunday or public holiday), hour by
 *   hour. Public holidays come from the site's published calendar, as everywhere else in the reports.
 * - For every complete day since the change, what the meters would have used without it is the usual use for that
 *   kind of day. So a different mix of days after the change (more Sundays, a holiday) never fakes a saving.
 *   The saving is expected minus measured, added up over those days. The day of the change itself is left out (it is
 *   part before and part after), as are days without complete readings, and days whose kind never appeared in the
 *   baseline. At most the first SAVINGS_MAX_DAYS_AFTER days after the change are counted.
 * - The range allows for how much the meters' use normally moves from day to day: the spread of the baseline days
 *   around the usual for their kind of day, both on the days since (which we cannot see without the change) and in the
 *   usual itself (it is an average of a few weeks). It is a 90% range: the true saving is very likely inside it.
 * - Until SAVINGS_MIN_DAYS_AFTER complete days have been counted, or while the range still includes zero, it is too
 *   early to tell.
 * - Readings are judged complete by the reports' own rule (hourlyReadings in before-after.ts): the site's official
 *   total for a change to the whole site, otherwise the listed meters added up.
 *
 * Money comes from the caller (`price`), which prices the expected and the measured use hour by hour at the site's own
 * tariff, peak and off-peak included. Carbon is at the site's grid emission factor.
 *
 * Pure: no fetching, no clock, no DOM.
 */
import { shiftScopeDate } from "./analysis-scope.js";
import type { AnalysisData, SiteChange } from "./analysis-types.js";
import { hourlyReadings } from "./before-after.js";

/** The baseline: this many calendar days before the change… */
export const SAVINGS_BASELINE_DAYS = 28;
/** …of which at least this many must have complete readings. */
export const SAVINGS_MIN_BASELINE_DAYS = 14;
/** Complete days after the change before a saving is called. */
export const SAVINGS_MIN_DAYS_AFTER = 7;
/** Only the first year after the change is counted. */
export const SAVINGS_MAX_DAYS_AFTER = 365;
/** Bumped whenever the baseline model changes shape or meaning, so a saved baseline from an older model is not reused. */
export const SAVINGS_MODEL_VERSION = 1;

export type SavingsDayType = "weekday" | "saturday" | "sunday_holiday";
export const SAVINGS_DAY_TYPES: readonly SavingsDayType[] = ["weekday", "saturday", "sunday_holiday"];

/** The kind of day a date is: a public holiday or planned closure counts with Sundays. */
export function savingsDayType(date: string, holidays: ReadonlyMap<string, string>): SavingsDayType {
  if (holidays.has(date)) return "sunday_holiday";
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 ? "sunday_holiday" : day === 6 ? "saturday" : "weekday";
}

/** The usual use for one kind of day: from how many baseline days, the day's total and each hour. */
export type SavingsBaselineType = { days: number; dailyKwh: number; hourlyKwh: number[] };

/**
 * What the meters normally used before the change. `spreadKwh` is how far a day's total normally moves from the usual
 * for its kind of day; `dof` the number of independent days behind it (days less kinds of day).
 */
export type SavingsBaseline = {
  version: number;
  /** Which change date and meters this baseline belongs to. */
  key: string;
  from: string; to: string;
  days: number; excludedDays: number;
  types: Partial<Record<SavingsDayType, SavingsBaselineType>>;
  spreadKwh: number; dof: number;
};

/**
 * - `upcoming`: no full day since the change in the readings yet.
 * - `no_baseline`: fewer than SAVINGS_MIN_BASELINE_DAYS complete days before the change (and none kept from before).
 * - `too_early`: fewer than SAVINGS_MIN_DAYS_AFTER complete days counted since the change.
 * - `unclear`: enough days, but the range still includes zero: no clear change yet.
 * - `saving`: the whole range is a saving.
 * - `increase`: the whole range is more use than expected.
 */
export type VerifiedSavingStatus = "upcoming" | "no_baseline" | "too_early" | "unclear" | "saving" | "increase";

/** One day since the change, for the chart. `lowKwh`–`highKwh` is the usual range for that kind of day. */
export type VerifiedSavingDay = {
  date: string; dayType: SavingsDayType;
  expectedKwh: number | null; lowKwh: number | null; highKwh: number | null;
  measuredKwh: number | null; counted: boolean;
  /** Why a day is not counted: readings missing, or no day of its kind in the baseline. */
  left?: "missing" | "no_like_day";
};

export type VerifiedSavingMoney = {
  currency: string;
  savedCost: number; lowCost: number; highCost: number;
  /** Whether the money includes the tax on the price (`taxName`, such as GST). */
  taxIncluded: boolean; taxName: string | null;
  /** Peak and off-peak prices were used. */
  timeOfUse: boolean;
};

export type VerifiedSavingCarbon = { kgCo2ePerKwh: number; savedKg: number; lowKg: number; highKg: number };

/** The saving so far. Positive is a saving; `savedPct` is of the expected use. */
export type VerifiedSavingFigures = {
  expectedKwh: number; measuredKwh: number; savedKwh: number; savedPct: number | null;
  lowKwh: number; highKwh: number;
  money: VerifiedSavingMoney | null;
  carbon: VerifiedSavingCarbon | null;
};

export type VerifiedSaving = {
  changeId: string;
  status: VerifiedSavingStatus;
  /** The whole site (its official total), or only the meters the change affects (added up). */
  scope: "site" | "meters";
  /** The meters measured; meters listed on the change but no longer on the site are in `missingMeterIds` instead. */
  meterIds: string[]; missingMeterIds: string[];
  changeDate: string;
  /** The last day the readings were looked at. */
  lastDate: string;
  /**
   * The days before the change: complete ones and ones left out. `source` is "saved" when a baseline kept from an
   * earlier look stands in for readings no longer kept. Null only when no meter is left to measure.
   */
  baseline: null | { from: string; to: string; days: number; excludedDays: number; source: "readings" | "saved"; savedAt?: string };
  after: {
    from: string | null; to: string | null;
    /** Complete days counted. */
    days: number;
    /** Days since the change without complete readings, and days whose kind never appeared in the baseline. */
    missingDays: number; unmatchedDays: number;
    /** The change is more than SAVINGS_MAX_DAYS_AFTER days old: only its first year is counted. */
    capped: boolean;
  };
  figures: VerifiedSavingFigures | null;
  days: VerifiedSavingDay[];
};

/** The expected and measured use of one counted day, hour by hour, for pricing at the site's tariff. */
export type VerifiedSavingHours = { date: string; expected: number[]; measured: number[] };

/** Prices the counted days' expected and measured use; null when the site has no usable rate. */
export type VerifiedSavingPrice = (hours: readonly VerifiedSavingHours[]) => null | {
  currency: string; expectedCost: number; measuredCost: number; taxIncluded: boolean; taxName: string | null; timeOfUse: boolean;
};

export type VerifiedSavingWork = {
  result: VerifiedSaving;
  /** The baseline used, and the one to keep for later when it was worked out afresh and differs from `saved`. */
  baseline: SavingsBaseline | null;
  baselineToSave: SavingsBaseline | null;
};

const datesBetween = (from: string, to: string): string[] => {
  const dates: string[] = [];
  for (let date = from; date <= to; date = shiftScopeDate(date, 1)) dates.push(date);
  return dates;
};
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/**
 * One-sided 95% points of Student's t (a two-sided 90% range) by degrees of freedom. A baseline of a few weeks has few
 * days, so the range is a little wider than the normal curve's 1.645 would make it.
 */
const T_95 = [Infinity, 6.314, 2.92, 2.353, 2.132, 2.015, 1.943, 1.895, 1.86, 1.833, 1.812, 1.796, 1.782, 1.771, 1.761, 1.753, 1.746, 1.74, 1.734, 1.729, 1.725, 1.721, 1.717, 1.714, 1.711, 1.708, 1.706, 1.703, 1.701, 1.699, 1.697];
export const rangeFactor = (dof: number): number => dof < 1 ? Infinity : dof < T_95.length ? T_95[Math.floor(dof)]! : dof <= 40 ? 1.684 : dof <= 60 ? 1.671 : dof <= 120 ? 1.658 : 1.645;

/** The key a baseline is kept under: the model, the change date and the meters measured. */
export const savingsBaselineKey = (changeDate: string, meterIds: readonly string[]) =>
  `v${SAVINGS_MODEL_VERSION}|${changeDate}|${meterIds.length ? [...meterIds].sort().join(",") : "site"}`;

/** Every meter the readings know, wherever they list it. */
function knownMeters(data: AnalysisData): Set<string> {
  const ids = new Set<string>();
  for (const scope of [data.current.project, ...data.current.spaces, ...(data.previous ? [data.previous.project, ...data.previous.spaces] : []), ...(data.history ? [data.history] : [])]) for (const meter of scope.meters) ids.add(meter.id);
  for (const meter of data.groups?.meters ?? []) ids.add(meter.id);
  return ids;
}

/** The days before the change: how many had complete readings, and the baseline from them (null with too few). */
export function savingsBaseline(data: AnalysisData, changeDate: string, meterIds: readonly string[]): { from: string; to: string; days: number; excludedDays: number; model: SavingsBaseline | null } {
  const from = shiftScopeDate(changeDate, -SAVINGS_BASELINE_DAYS), to = shiftScopeDate(changeDate, -1);
  const window = datesBetween(from, to);
  const usable = hourlyReadings(data, meterIds, window).filter((day): day is { date: string; hours: number[]; complete: true } => day.complete && day.hours != null);
  const counts = { from, to, days: usable.length, excludedDays: window.length - usable.length };
  if (usable.length < SAVINGS_MIN_BASELINE_DAYS) return { ...counts, model: null };
  const byType = new Map<SavingsDayType, number[][]>();
  for (const day of usable) {
    const type = savingsDayType(day.date, data.holidays);
    byType.set(type, [...(byType.get(type) ?? []), day.hours]);
  }
  const types: SavingsBaseline["types"] = {};
  let squares = 0;
  for (const type of SAVINGS_DAY_TYPES) {
    const days = byType.get(type);
    if (!days?.length) continue;
    const hourlyKwh = Array.from({ length: 24 }, (_, hour) => sum(days.map(hours => hours[hour]!)) / days.length);
    const dailyKwh = sum(days.map(hours => sum(hours))) / days.length;
    for (const hours of days) squares += (sum(hours) - dailyKwh) ** 2;
    types[type] = { days: days.length, dailyKwh, hourlyKwh };
  }
  const dof = usable.length - Object.keys(types).length;
  return { ...counts, model: { version: SAVINGS_MODEL_VERSION, key: savingsBaselineKey(changeDate, meterIds), from, to, days: usable.length, excludedDays: counts.excludedDays, types, spreadKwh: dof > 0 ? Math.sqrt(squares / dof) : 0, dof } };
}

/** Whether a kept baseline can stand in: the same model, change date and meters, and enough days. */
const usableSaved = (saved: SavingsBaseline | null | undefined, key: string): saved is SavingsBaseline =>
  !!saved && saved.version === SAVINGS_MODEL_VERSION && saved.key === key && saved.days >= SAVINGS_MIN_BASELINE_DAYS && saved.dof > 0;

/**
 * The verified saving of one change, from readings up to `lastDate` (see the method at the top). `saved` is the
 * baseline kept from an earlier look: it is used instead of the readings when it was worked out from more complete
 * days (the readings before the change may since have passed the client's reading retention).
 */
export function verifySaving(input: { data: AnalysisData; change: SiteChange; lastDate: string; saved?: SavingsBaseline | null; savedAt?: string; price?: VerifiedSavingPrice }): VerifiedSavingWork {
  const { data, change, lastDate } = input;
  const known = knownMeters(data);
  const scope: VerifiedSaving["scope"] = change.meterIds.length ? "meters" : "site";
  const meterIds = change.meterIds.filter(id => known.has(id));
  const missingMeterIds = change.meterIds.filter(id => !known.has(id));
  const afterFrom = shiftScopeDate(change.date, 1);
  const cap = shiftScopeDate(change.date, SAVINGS_MAX_DAYS_AFTER);
  const afterTo = lastDate < cap ? lastDate : cap;
  const empty = (status: VerifiedSavingStatus, baseline: VerifiedSaving["baseline"] = null): VerifiedSaving => ({
    changeId: change.id, status, scope, meterIds, missingMeterIds, changeDate: change.date, lastDate, baseline,
    after: { from: null, to: null, days: 0, missingDays: 0, unmatchedDays: 0, capped: false }, figures: null, days: [],
  });
  // Every listed meter has gone from the site: nothing left to measure.
  if (scope === "meters" && !meterIds.length) return { result: empty("no_baseline"), baseline: null, baselineToSave: null };

  const key = savingsBaselineKey(change.date, meterIds);
  const fresh = savingsBaseline(data, change.date, meterIds);
  const saved = usableSaved(input.saved, key) ? input.saved : null;
  const baseline = fresh.model && (!saved || fresh.model.days >= saved.days) ? fresh.model : saved;
  const fromSaved = !!baseline && baseline === saved;
  const baselineToSave = fresh.model && baseline === fresh.model && JSON.stringify(fresh.model) !== JSON.stringify(input.saved ?? null) ? fresh.model : null;
  const baselineInfo = fromSaved && saved
    ? { from: saved.from, to: saved.to, days: saved.days, excludedDays: saved.excludedDays, source: "saved" as const, ...(input.savedAt ? { savedAt: input.savedAt } : {}) }
    : { from: fresh.from, to: fresh.to, days: fresh.days, excludedDays: fresh.excludedDays, source: "readings" as const };
  if (afterFrom > lastDate) return { result: empty("upcoming", baselineInfo), baseline, baselineToSave };
  if (!baseline) return { result: empty("no_baseline", baselineInfo), baseline: null, baselineToSave: null };

  const factor = rangeFactor(baseline.dof);
  const readings = hourlyReadings(data, meterIds, datesBetween(afterFrom, afterTo));
  const counted: Array<{ type: SavingsDayType; expected: number[]; measured: number[]; date: string }> = [];
  const days: VerifiedSavingDay[] = readings.map(reading => {
    const dayType = savingsDayType(reading.date, data.holidays);
    const usual = baseline.types[dayType];
    const measuredKwh = reading.hours ? sum(reading.hours) : null;
    const spread = usual ? factor * baseline.spreadKwh * Math.sqrt(1 + 1 / usual.days) : 0;
    const day: VerifiedSavingDay = {
      date: reading.date, dayType, expectedKwh: usual?.dailyKwh ?? null,
      lowKwh: usual ? Math.max(0, usual.dailyKwh - spread) : null, highKwh: usual ? usual.dailyKwh + spread : null,
      measuredKwh, counted: false,
    };
    if (!reading.complete || !reading.hours) return { ...day, left: "missing" };
    if (!usual) return { ...day, left: "no_like_day" };
    counted.push({ type: dayType, expected: usual.hourlyKwh, measured: reading.hours, date: reading.date });
    return { ...day, counted: true };
  });
  const after: VerifiedSaving["after"] = {
    from: afterFrom, to: afterTo, days: counted.length,
    missingDays: days.filter(day => day.left === "missing").length, unmatchedDays: days.filter(day => day.left === "no_like_day").length,
    capped: lastDate > cap,
  };

  let figures: VerifiedSavingFigures | null = null;
  if (counted.length) {
    const expectedKwh = sum(counted.map(day => sum(day.expected)));
    const measuredKwh = sum(counted.map(day => sum(day.measured)));
    const savedKwh = expectedKwh - measuredKwh;
    // The day-to-day spread on each day counted, and in each kind of day's usual (shared by every day of that kind).
    const perType = new Map<SavingsDayType, number>();
    for (const day of counted) perType.set(day.type, (perType.get(day.type) ?? 0) + 1);
    const variance = baseline.spreadKwh ** 2 * (counted.length + sum([...perType].map(([type, count]) => count ** 2 / baseline.types[type]!.days)));
    const half = factor * Math.sqrt(variance);
    const lowKwh = savedKwh - half, highKwh = savedKwh + half;
    const priced = input.price?.(counted.map(day => ({ date: day.date, expected: day.expected, measured: day.measured }))) ?? null;
    let money: VerifiedSavingMoney | null = null;
    if (priced) {
      const savedCost = priced.expectedCost - priced.measuredCost;
      // The range in money at the price of the energy saved, so the figure always sits inside its own range; with
      // next to nothing saved, at the average price of the expected use.
      const rate = Math.abs(savedKwh) > expectedKwh * 0.005 && savedKwh !== 0 ? savedCost / savedKwh : expectedKwh > 0 ? priced.expectedCost / expectedKwh : 0;
      const ends = [lowKwh * rate, highKwh * rate];
      money = { currency: priced.currency, savedCost, lowCost: Math.min(...ends), highCost: Math.max(...ends), taxIncluded: priced.taxIncluded, taxName: priced.taxName, timeOfUse: priced.timeOfUse };
    }
    const factorCo2 = data.carbon && Number.isFinite(data.carbon.kgCo2ePerKwh) && data.carbon.kgCo2ePerKwh >= 0 ? data.carbon.kgCo2ePerKwh : null;
    figures = {
      expectedKwh, measuredKwh, savedKwh, savedPct: expectedKwh > 0 ? savedKwh / expectedKwh * 100 : null, lowKwh, highKwh, money,
      carbon: factorCo2 == null ? null : { kgCo2ePerKwh: factorCo2, savedKg: savedKwh * factorCo2, lowKg: lowKwh * factorCo2, highKg: highKwh * factorCo2 },
    };
  }
  const tolerance = 1e-9 * Math.max(1, figures?.expectedKwh ?? 0);
  const status: VerifiedSavingStatus = counted.length < SAVINGS_MIN_DAYS_AFTER || !figures ? "too_early"
    : figures.lowKwh > tolerance ? "saving" : figures.highKwh < -tolerance ? "increase" : "unclear";
  return {
    result: { changeId: change.id, status, scope, meterIds, missingMeterIds, changeDate: change.date, lastDate, baseline: baselineInfo, after, figures, days },
    baseline, baselineToSave,
  };
}

/**
 * Changes whose savings overlap, by change id: they measure some of the same meters (a change to the whole site
 * measures them all) over some of the same days since. Each one's saving is right on its own, but they cannot simply
 * be added up.
 */
export function overlappingChanges(changes: ReadonlyArray<Pick<SiteChange, "id" | "date" | "meterIds">>, lastDate: string): Map<string, string[]> {
  const span = (change: Pick<SiteChange, "date">) => {
    const from = shiftScopeDate(change.date, 1), cap = shiftScopeDate(change.date, SAVINGS_MAX_DAYS_AFTER);
    return { from, to: lastDate < cap ? lastDate : cap };
  };
  const shares = (a: readonly string[], b: readonly string[]) => !a.length || !b.length || a.some(id => b.includes(id));
  const found = new Map<string, string[]>();
  for (const change of changes) {
    const mine = span(change);
    if (mine.from > mine.to) continue;
    const others = changes.filter(other => {
      if (other.id === change.id || !shares(change.meterIds, other.meterIds)) return false;
      const theirs = span(other);
      return theirs.from <= theirs.to && theirs.from <= mine.to && mine.from <= theirs.to;
    }).map(other => other.id);
    if (others.length) found.set(change.id, others);
  }
  return found;
}

/** A change's verified saving as the Savings page and the advisor show it. */
export type VerifiedSavingReport = VerifiedSaving & {
  title: string; note?: string | undefined; expectedKwhPerMonth?: number | undefined;
  /** The meters measured, as readers know them; empty for the whole site. */
  meters: Array<{ id: string; name: string }>;
  /** Other changes whose savings overlap with this one's (see overlappingChanges). */
  overlaps: Array<{ id: string; title: string }>;
};
