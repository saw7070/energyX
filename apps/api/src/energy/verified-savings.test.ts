/**
 * Proof of savings (packages/site-report verified-savings.ts): a baseline from the 4 weeks before a change, the usual
 * use for each kind of day hour by hour, expected minus measured since, with a range from the day-to-day spread.
 * Made-up sample readings only.
 */
import { describe, expect, it } from "vitest";
import {
  overlappingChanges, savingsBaseline, shiftScopeDate, verifiedSavingLine, verifiedSavingMessages, verifiedSavingMethod, verifiedSavingNotes, verifiedSavingSummary, verifySaving,
  type AnalysisData, type ScopeMeter, type SiteChange, type TrendCell, type TrendSeries, type VerifiedSaving, type VerifiedSavingReport,
} from "@datafoundry/site-report";

const datesBetween = (from: string, to: string) => { const dates: string[] = []; for (let date = from; date <= to; date = shiftScopeDate(date, 1)) dates.push(date); return dates; };
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Corridor lights: most of the day's energy at night. Each hour's share of a day, adding up to 1. */
const WEIGHTS = Array.from({ length: 24 }, (_, hour) => hour < 7 || hour >= 19 ? 1 : 0.1);
const WEIGHT_SUM = WEIGHTS.reduce((sum, value) => sum + value, 0);
/** A day's kWh by kind of day: weekdays busiest, Saturdays less, Sundays and public holidays least. */
const USUAL = { weekday: 100, saturday: 60, sunday_holiday: 40 };
const HOLIDAY = "2026-11-23"; // a made-up public holiday on a Monday
const HOLIDAYS = new Map([[HOLIDAY, "Sample Holiday"]]);
const kindOf = (date: string): keyof typeof USUAL => HOLIDAYS.has(date) || weekdayOf(date) === 0 ? "sunday_holiday" : weekdayOf(date) === 6 ? "saturday" : "weekday";

type DayKwh = (date: string) => number;
type SeriesOptions = { missing?: (date: string) => boolean; shortDay?: (date: string) => boolean };
function series(id: string, dates: string[], kwh: DayKwh, options: SeriesOptions = {}): TrendSeries {
  return { id, expectedMinutesPerHour: 60, cells: dates.flatMap(date => options.missing?.(date) ? [] : WEIGHTS.flatMap((weight, hour): TrendCell[] =>
    options.shortDay?.(date) && hour >= 20 ? [] : [[date, hour, kwh(date) * weight / WEIGHT_SUM, 60, 0, 0]])) };
}
const meter = (id: string, name: string, s: TrendSeries): ScopeMeter => ({ id, name, location: "", category: "light", official: true, series: s });

/** A sample site: corridor lights plus a pump; the site's total is both. */
function site(input: { from: string; to: string; corridor: DayKwh; pump?: DayKwh; options?: SeriesOptions }): AnalysisData {
  const dates = datesBetween(input.from, input.to);
  const pump = input.pump ?? (() => 20);
  const corridor = series("corridor", dates, input.corridor, input.options);
  const pumpSeries = series("pump", dates, pump, input.options);
  const total = series("__scope__", dates, date => input.corridor(date) + pump(date), input.options);
  return {
    projectId: "sample", projectName: "Sample Court", timezone: "Asia/Singapore", snapshotId: null,
    current: { project: { id: "project", name: "Sample Court", dates, timezone: "Asia/Singapore", total, types: {}, meters: [meter("corridor", "Corridor lights", corridor), meter("pump", "Water pump", pumpSeries)], usageKwh: null, peakKw: null, peakAt: null, cost: null, typeTotals: {}, coverage: 100 }, spaces: [] },
    previous: null, history: null, circuits: [], holidays: HOLIDAYS, openingHours: null, actions: [],
    carbon: { kgCo2ePerKwh: 0.402, year: 2024, source: "Sample" },
  };
}

const CHANGE_DATE = "2026-11-17"; // a Tuesday; the 28 days before it are four whole weeks: 20 weekdays, 4 Saturdays, 4 Sundays
const BASELINE_FROM = "2026-10-20";
/** Within each kind of day, alternately 5% above and 5% below the usual, so the baseline's usual is exact. */
function wobbly(from: string): DayKwh {
  const index = new Map<string, number>();
  const seen: Record<string, number> = {};
  for (const date of datesBetween(from, "2027-12-31")) { const kind = kindOf(date); index.set(date, seen[kind] = (seen[kind] ?? -1) + 1); }
  return date => USUAL[kindOf(date)] * (index.get(date)! % 2 === 0 ? 1.05 : 0.95);
}
const lights = (change: string, cut: number, after: DayKwh = date => USUAL[kindOf(date)]): DayKwh => {
  const before = wobbly(BASELINE_FROM);
  return date => date < change ? before(date) : after(date) * (1 - cut);
};
const change = (meterIds: string[] = ["corridor"], date = CHANGE_DATE): SiteChange => ({ id: "dim", title: "Corridor lights: earlier night step-down", date, meterIds });
const report = (result: VerifiedSaving, extra: Partial<VerifiedSavingReport> = {}): VerifiedSavingReport =>
  ({ ...result, title: "Corridor lights: earlier night step-down", meters: result.meterIds.map(id => ({ id, name: id === "corridor" ? "Corridor lights" : id })), overlaps: [], ...extra });

describe("verified savings", () => {
  it("expects each day by its own kind, so a holiday and extra weekend days after the change do not fake a saving", () => {
    // 12 days after: 7 weekdays, 2 Saturdays and 3 Sundays or holidays, against 20/4/4 before. Use falls a true 10%.
    const data = site({ from: BASELINE_FROM, to: "2026-11-29", corridor: lights(CHANGE_DATE, 0.1) });
    const { result, baseline, baselineToSave } = verifySaving({ data, change: change(), lastDate: "2026-11-29" });
    expect(baseline).toMatchObject({ days: 28, excludedDays: 0, dof: 25 });
    expect(baseline!.types.weekday!.dailyKwh).toBeCloseTo(100, 9);
    expect(baseline!.types.saturday!.dailyKwh).toBeCloseTo(60, 9);
    expect(baseline!.types.sunday_holiday!.dailyKwh).toBeCloseTo(40, 9);
    // Hour by hour too: most of a weekday's energy is in the night hours.
    expect(baseline!.types.weekday!.hourlyKwh[22]).toBeCloseTo(100 / WEIGHT_SUM, 9);
    expect(baselineToSave).toBe(baseline);
    expect(result.after).toMatchObject({ from: "2026-11-18", to: "2026-11-29", days: 12, missingDays: 0, unmatchedDays: 0, capped: false });
    const expected = 7 * 100 + 2 * 60 + 3 * 40;
    expect(result.figures!.expectedKwh).toBeCloseTo(expected, 6);
    expect(result.figures!.savedKwh).toBeCloseTo(expected * 0.1, 6);
    expect(result.figures!.savedPct).toBeCloseTo(10, 6);
    expect(result.status).toBe("saving");
    // A plain average day before and after would have called it far more than 10%: the days after were quieter kinds.
    const naive = 1 - (expected * 0.9 / 12) / ((20 * 100 + 4 * 60 + 4 * 40) / 28);
    expect(naive).toBeGreaterThan(0.17);
    // The range: the spread of the baseline days (5% either way) on the 12 days, and in each kind's usual.
    const spread = Math.sqrt((20 * 25 + 4 * 9 + 4 * 4) / 25);
    const half = 1.708 * spread * Math.sqrt(12 + 49 / 20 + 4 / 4 + 9 / 4);
    expect(result.figures!.lowKwh).toBeCloseTo(expected * 0.1 - half, 6);
    expect(result.figures!.highKwh).toBeCloseTo(expected * 0.1 + half, 6);
    // Each day's band is the usual range for its kind of day; the holiday is expected like a Sunday.
    expect(result.days.find(day => day.date === HOLIDAY)).toMatchObject({ dayType: "sunday_holiday", counted: true });
    expect(result.days.find(day => day.date === HOLIDAY)!.expectedKwh).toBeCloseTo(40, 9);
    const text = report(result);
    expect(verifiedSavingLine(text)).toBe("Saved 94 kWh since 17 Nov");
    expect(verifiedSavingSummary(text)).toBe("Since 17 Nov, this change has saved about 94 kWh (38 kg CO₂). That is about 10% of what Corridor lights would otherwise have used. Allowing for normal day-to-day ups and downs, the saving is between 60 kWh and 128 kWh.");
    expect(verifiedSavingMethod(text)).toContain("We take the 28 days before the change (20 Oct to 16 Nov)");
  });

  it("leaves out days with readings missing on either side, and says how many", () => {
    // Two weekdays and two Saturdays before the change (one above and one below the usual of each), two days since.
    const missing = new Set(["2026-10-22", "2026-10-24", "2026-10-29", "2026-10-31", "2026-11-20", "2026-11-25"]);
    const data = site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.2), options: { missing: date => missing.has(date), shortDay: date => date === "2026-11-30" } });
    const { result } = verifySaving({ data, change: change(), lastDate: "2026-12-07" });
    expect(result.baseline).toMatchObject({ days: 24, excludedDays: 4, source: "readings" });
    // 20 days since the change: 2 with no readings and one cut short are left out.
    expect(result.after).toMatchObject({ days: 17, missingDays: 3 });
    expect(result.days.filter(day => day.left === "missing").map(day => day.date)).toEqual(["2026-11-20", "2026-11-25", "2026-11-30"]);
    // A day cut short still shows what was measured, but is never counted.
    expect(result.days.find(day => day.date === "2026-11-30")!.measuredKwh).toBeGreaterThan(0);
    const counted = result.days.filter(day => day.counted);
    const expected = counted.reduce((sum, day) => sum + USUAL[kindOf(day.date)], 0);
    expect(result.figures!.expectedKwh).toBeCloseTo(expected, 4);
    expect(result.figures!.savedPct).toBeCloseTo(20, 4);
    expect(result.status).toBe("saving");
    expect(verifiedSavingNotes(report(result))).toContain("Left out because readings were missing: 4 days before the change and 3 days since.");
  });

  it("says it is too early to tell with fewer than 7 full days since the change", () => {
    const data = site({ from: BASELINE_FROM, to: "2026-11-21", corridor: lights(CHANGE_DATE, 0.3) });
    const { result } = verifySaving({ data, change: change(), lastDate: "2026-11-21" });
    expect(result.after.days).toBe(4);
    expect(result.status).toBe("too_early");
    expect(verifiedSavingLine(report(result))).toBe("4 of 7 days counted");
    expect(verifiedSavingSummary(report(result))).toBe("Too early to tell. We need at least 7 full days of readings after the change; so far there are 4.");
  });

  it("shows no clear saving when nothing changed, however the days fall", () => {
    // The same wobble carries on after the change date: nothing was really done.
    const data = site({ from: BASELINE_FROM, to: "2026-12-16", corridor: wobbly(BASELINE_FROM) });
    const { result } = verifySaving({ data, change: change(), lastDate: "2026-12-16" });
    expect(result.after.days).toBe(29);
    expect(Math.abs(result.figures!.savedPct!)).toBeLessThan(1);
    expect(result.figures!.lowKwh).toBeLessThan(0);
    expect(result.figures!.highKwh).toBeGreaterThan(0);
    expect(result.status).toBe("unclear");
    expect(verifiedSavingSummary(report(result))).toMatch(/^Too early to tell\. Since 17 Nov, Corridor lights used about/);
  });

  it("calls more use an increase only when the whole range is above what was expected", () => {
    const data = site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, -0.15) });
    const { result } = verifySaving({ data, change: change(), lastDate: "2026-12-07" });
    expect(result.status).toBe("increase");
    expect(result.figures!.savedPct).toBeCloseTo(-15, 6);
    expect(verifiedSavingSummary(report(result))).toMatch(/^Since 17 Nov, Corridor lights used about \d+ kWh more than expected/);
  });

  it("measures only the meters a change affects, and the site's total for a change to the whole site", () => {
    // The pump doubles after the change date, the corridor lights fall 10%: the lights' change stays a 10% saving.
    const pump = (date: string) => date > CHANGE_DATE ? 40 : 20;
    const data = site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1), pump });
    const lightsOnly = verifySaving({ data, change: change(["corridor", "gone-meter"]), lastDate: "2026-12-07" }).result;
    expect(lightsOnly).toMatchObject({ scope: "meters", meterIds: ["corridor"], missingMeterIds: ["gone-meter"], status: "saving" });
    expect(lightsOnly.figures!.savedPct).toBeCloseTo(10, 6);
    expect(verifiedSavingNotes(report(lightsOnly))).toContain("1 meter this change lists is no longer on the site and is left out.");
    const wholeSite = verifySaving({ data, change: change([]), lastDate: "2026-12-07" }).result;
    expect(wholeSite.scope).toBe("site");
    expect(wholeSite.figures!.savedKwh).toBeLessThan(0);
    const gone = verifySaving({ data, change: change(["gone-meter"]), lastDate: "2026-12-07" }).result;
    expect(gone.status).toBe("no_baseline");
    expect(verifiedSavingSummary(report(gone))).toContain("none of the meters this change lists are on the site any more");
  });

  it("needs 14 full days before the change, and waits for a change still to come", () => {
    const short = site({ from: "2026-11-07", to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1) });
    const { result } = verifySaving({ data: short, change: change(), lastDate: "2026-12-07" });
    expect(result).toMatchObject({ status: "no_baseline", baseline: { days: 10, excludedDays: 18 }, figures: null });
    expect(verifiedSavingSummary(report(result))).toBe("We can't work out a saving: only 10 of the 28 days before the change have full readings, and we need at least 14.");
    const ahead = verifySaving({ data: short, change: change(["corridor"], "2026-12-20"), lastDate: "2026-12-07" }).result;
    expect(ahead.status).toBe("upcoming");
    expect(verifiedSavingSummary(report(ahead))).toBe("This change starts on 20 Dec. Savings are counted from the day after, once its readings are in.");
  });

  it("keeps using a saved baseline once the readings before the change are no longer kept", () => {
    const full = site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1) });
    const first = verifySaving({ data: full, change: change(), lastDate: "2026-12-07" });
    // Months later, readings before 10 Nov have been removed: only 7 days of the baseline are left.
    const trimmed = site({ from: "2026-11-10", to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1) });
    const later = verifySaving({ data: trimmed, change: change(), lastDate: "2026-12-07", saved: first.baseline, savedAt: "2026-12-08T00:00:00.000Z" });
    expect(later.result.baseline).toMatchObject({ source: "saved", days: 28 });
    expect(later.baselineToSave).toBeNull();
    expect(later.result.figures!.savedKwh).toBeCloseTo(first.result.figures!.savedKwh, 9);
    expect(verifiedSavingNotes(report(later.result))).toContain("The readings from before the change are no longer kept, so this uses the usual use worked out from them earlier.");
    // A baseline saved for another date or other meters is never used.
    const other = savingsBaseline(full, "2026-11-10", ["corridor"]).model;
    expect(verifySaving({ data: trimmed, change: change(), lastDate: "2026-12-07", saved: other }).result.status).toBe("no_baseline");
    // Nothing new to keep when the readings give the very baseline already kept.
    expect(verifySaving({ data: full, change: change(), lastDate: "2026-12-07", saved: first.baseline }).baselineToSave).toBeNull();
  });

  it("prices the saving from the expected and measured use, with the range at the price of the energy saved", () => {
    const data = site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1) });
    // Night hours at a cheaper rate than the day: most of these lights' saving is at the night rate.
    const rate = (hour: number) => hour < 7 || hour >= 19 ? 0.2 : 0.4;
    const cost = (hours: number[]) => hours.reduce((sum, kwh, hour) => sum + kwh * rate(hour), 0);
    const { result } = verifySaving({ data, change: change(), lastDate: "2026-12-07", price: hours => ({
      currency: "SGD", expectedCost: hours.reduce((sum, day) => sum + cost(day.expected), 0), measuredCost: hours.reduce((sum, day) => sum + cost(day.measured), 0), taxIncluded: true, taxName: "GST", timeOfUse: true,
    }) });
    const money = result.figures!.money!;
    const perKwh = (12 * 0.2 + 12 * 0.1 * 0.4) / WEIGHT_SUM;
    expect(money.savedCost).toBeCloseTo(result.figures!.savedKwh * perKwh, 6);
    expect(money.lowCost).toBeCloseTo(result.figures!.lowKwh * perKwh, 6);
    expect(money.highCost).toBeCloseTo(result.figures!.highKwh * perKwh, 6);
    expect(verifiedSavingLine(report(result))).toMatch(/^Saved \d+ kWh \(S\$\d+\.\d\d\) since 17 Nov$/);
    expect(verifiedSavingMethod(report(result))).toContain("Money is at the site's electricity rate, peak and off-peak, including GST.");
  });

  it("finds changes whose savings overlap: shared meters over shared days", () => {
    const changes = [
      { id: "lights", date: "2026-11-01", meterIds: ["corridor"] },
      { id: "site", date: "2026-11-20", meterIds: [] },
      { id: "pump", date: "2026-11-05", meterIds: ["pump"] },
      { id: "later", date: "2026-12-20", meterIds: ["corridor"] },
    ];
    const overlaps = overlappingChanges(changes, "2026-12-07");
    expect(overlaps.get("lights")).toEqual(["site"]);
    expect(overlaps.get("pump")).toEqual(["site"]);
    expect(overlaps.get("site")).toEqual(["lights", "pump"]);
    // A change still to come overlaps nothing yet.
    expect(overlaps.has("later")).toBe(false);
    const text = verifiedSavingNotes(report(verifySaving({ data: site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1) }), change: change(), lastDate: "2026-12-07" }).result, { overlaps: [{ id: "site", title: "LED retrofit" }] }));
    expect(text).toContain("This change shares meters with “LED retrofit”. Their savings overlap, so don't add them together.");
  });

  it("words every sentence in every language, with the same blanks", () => {
    const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    const keys = Object.keys(verifiedSavingMessages.en).sort() as Array<keyof typeof verifiedSavingMessages.en>;
    for (const locale of ["zh-Hans", "ms"] as const) {
      expect(Object.keys(verifiedSavingMessages[locale]).sort()).toEqual(keys);
      for (const key of keys) expect(blanks(verifiedSavingMessages[locale][key]), `${key} (${locale})`).toEqual(blanks(verifiedSavingMessages.en[key]));
    }
    const data = site({ from: BASELINE_FROM, to: "2026-12-07", corridor: lights(CHANGE_DATE, 0.1) });
    const text = report(verifySaving({ data, change: change(), lastDate: "2026-12-07" }).result, { expectedKwhPerMonth: 100, overlaps: [{ id: "x", title: "LED" }] });
    for (const locale of ["en", "zh-Hans", "ms"] as const) {
      const words = [verifiedSavingLine(text, locale), verifiedSavingSummary(text, locale), ...verifiedSavingNotes(text, locale), verifiedSavingMethod(text, locale)].join(" ");
      expect(words, locale).not.toMatch(/[{}]/);
    }
  });

  it("counts only the first year after a change", () => {
    const data = site({ from: BASELINE_FROM, to: "2027-12-31", corridor: lights(CHANGE_DATE, 0.1) });
    const { result } = verifySaving({ data, change: change(), lastDate: "2027-12-31" });
    expect(result.after).toMatchObject({ from: "2026-11-18", to: "2027-11-17", days: 365, capped: true });
    expect(verifiedSavingNotes(report(result))).toContain("Only the first year after the change is counted, up to 17 Nov.");
  });
});
