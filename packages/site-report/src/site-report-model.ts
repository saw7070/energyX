/**
 * The site energy report: a fixed, story-led report for decision makers, computed from the same readings as the
 * Analysis page. Every figure and sentence comes from this file so the report is testable and never varies in shape.
 *
 * Structure (same as the reference Tuya Office report): masthead, headline finding, four key figures, then
 * 1 property profile & circuit map, 2 30-day estimate & bill, 3 weekday / weekend / base-load benchmark,
 * 4 weekday hour-by-hour pattern, 5 abnormality screening by circuit.
 */
import { polygonOf, spatialRoomTitle, type ProjectSpatialReference } from "@datafoundry/contracts";
import type { AnalysisData, ScopeData, ScopeMeter, TrendSeries } from "./analysis-types.js";
import { alwaysOnKw, averageFullDay, effectiveHours, hoursRangeLabel, isOvernight, localDayType, openWindowStart, quietHours, scopeDays, shortDate, timeBuckets, weekdayShort, type AnalysisCategory, type AnalysisDay, type HoursMeaning } from "./analysis-model.js";
import { listText } from "./analysis-messages.js";
import { forHoursMeaning, forOneDay, translatorFor, type EnergyIqLocale, type Translate } from "./locale.js";
import { formatPeriod } from "./report-period.js";
import { analysisGroupTree, biggestMeterGroup, inSavedOrder, type MeterGroupNode, type MeterGroupTree } from "./meter-groups.js";
import { comparableGroups, energyPerLight, groupBreakdown, groupProfileLines, LIKE_CLOSE_SHARE, likeForLike, meterSeries, metersWithNoUse, mustRunIds, NO_USE_KWH, type BreakdownRow, type ProfileLine } from "./group-insights.js";
import { DAY_PARTS, siteReportModelMessages, type SiteReportModelKey } from "./site-report-model-messages.js";
import { idleIds as idleMeterIds, notInUseIds, silentByDesignIds, withMetersInUse } from "./meters-in-use.js";
import { standoutReport, type StandoutReport } from "./standout-report.js";
import { alwaysOnByDesignIds, alwaysOnByDesignKw } from "./always-on-by-design.js";
import { allowedShare, DAYTIME_NAMED_MIN_KWH, daytimeUse, onTime, ON_TIME_MARGIN_MINUTES, type DaytimeUse } from "./daytime-use.js";

type T = Translate<SiteReportModelKey>;
/** The report's wording; `oneDay` picks the "day." variant of a sentence for a report on a single day. */
const modelText = (locale: EnergyIqLocale, oneDay = false) => forOneDay(translatorFor(siteReportModelMessages, locale), siteReportModelMessages, oneDay);
/** The same wording, using the "lights." variant of a sentence when the hours are lights-on hours. */
const hoursText = (locale: EnergyIqLocale, meaning: HoursMeaning, oneDay = false) => forHoursMeaning(modelText(locale, oneDay), siteReportModelMessages, meaning);
/** For lights-on hours, a daytime share at or above this is worth a warning headline; below it no lights were left on. */
export const DAYTIME_NOTABLE_SHARE = 0.1;

// ---------- formatting ----------
// Numbers keep one format (1,234.5) in every language, so figures match the rest of EnergyIQ.
const grouped = (value: number, digits = 0) => value.toLocaleString("en-SG", { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const kwhText = (value: number) => `${grouped(value, value < 20 ? 1 : 0)} kWh`;
export const kwText = (value: number, digits = 2) => `${value.toFixed(digits)} kW`;
export const pctText = (share: number, digits = 0) => `${(share * 100).toFixed(digits)}%`;
/** "S$" for Singapore dollars, as on a local bill; the currency code otherwise. */
export const moneyText = (value: number, currency: string, digits = 0) => `${currency === "SGD" ? "S$" : `${currency} `}${grouped(value, digits)}`;
/** The hour on a 12-hour clock and the part of the day it falls in, for languages other than English. */
function clockParts(hour: number, locale: Exclude<EnergyIqLocale, "en">) {
  const h = hour % 24;
  return { hour: String(h % 12 === 0 ? 12 : h % 12), part: DAY_PARTS[locale].reduce((word, [from, name]) => h >= from ? name : word, "") };
}
/** 9 → "9 am", 13 → "1 pm", 24 → "midnight"; Chinese "上午9点", Malay "9 pagi". */
export const clock = (hour: number, locale: EnergyIqLocale = "en") => locale === "en"
  ? hour % 24 === 0 ? "midnight" : hour === 12 ? "noon" : hour < 12 ? `${hour} am` : `${hour - 12} pm`
  : modelText(locale)("clock.time", clockParts(hour, locale));
const bare = (hour: number) => String(hour % 12 === 0 ? 12 : hour % 12);
const sameHalf = (from: number, to: number) => (from < 12 && to < 12) || (from >= 12 && to > 12 && to < 24);
/** Two clock times, sharing the part of the day when both fall in it ("9–11 pagi"). */
function clockPair(from: number, to: number, locale: Exclude<EnergyIqLocale, "en">, same: "clock.range" | "clock.between", across: "clock.rangeAcross" | "clock.betweenAcross") {
  const a = clockParts(from, locale), b = clockParts(to, locale), t = modelText(locale);
  return a.part === b.part ? t(same, { part: a.part, from: a.hour, to: b.hour }) : t(across, { from: clock(from, locale), to: clock(to, locale) });
}
/** "9–10 am", "12–2 pm", "11 am – 1 pm", "9 am – noon"; Chinese "上午9点–下午6点", Malay "9 pagi – 6 petang". */
export const hourRange = (from: number, to: number, locale: EnergyIqLocale = "en") => locale === "en"
  ? sameHalf(from, to) ? `${bare(from)}–${clock(to)}` : `${clock(from)} – ${clock(to)}`
  : clockPair(from, to, locale, "clock.range", "clock.rangeAcross");
/** "9 and 10 am", "11 am and 1 pm"; Chinese "上午9点到10点", Malay "9 dan 10 pagi". */
export const hourBetween = (from: number, to: number, locale: EnergyIqLocale = "en") => locale === "en"
  ? sameHalf(from, to) ? `${bare(from)} and ${clock(to)}` : `${clock(from)} and ${clock(to)}`
  : clockPair(from, to, locale, "clock.between", "clock.betweenAcross");
/** English counts in words ("three distribution boards"); other languages use digits. */
const numberWord = (n: number, locale: EnergyIqLocale = "en") => locale === "en" ? ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n) : String(n);
const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A plain name inside a sentence: "Office area lights" → "office area lights"; "LED display" stays. */
const inline = (name: string) => /^[A-Z][a-z]/.test(name) ? name.charAt(0).toLowerCase() + name.slice(1) : name;
/** Sentences of one paragraph; Chinese runs them together without spaces. */
const sentences = (parts: string[], locale: EnergyIqLocale) => parts.filter(Boolean).join(locale === "zh-Hans" ? "" : " ");
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Mon"; Chinese "周一"; Malay "Isn". */
export const weekdayOf = (date: string, locale: EnergyIqLocale = "en") => locale === "en" ? DOW[new Date(`${date}T00:00:00Z`).getUTCDay()]! : weekdayShort(date, locale);
const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
/** Consecutive dates written as ranges: "18–19 Aug", "27 Aug", "1–3 Sep"; Chinese "8月18–19日". */
export function dateRuns(dates: string[], locale: EnergyIqLocale = "en") {
  const sorted = [...new Set(dates)].sort();
  const runs: string[][] = [];
  for (const date of sorted) {
    const last = runs.at(-1);
    if (last && Date.parse(`${date}T00:00:00Z`) - Date.parse(`${last.at(-1)}T00:00:00Z`) === 86_400_000) last.push(date); else runs.push([date]);
  }
  const day = (date: string) => shortDate(date, locale);
  return runs.map(run => {
    const first = run[0]!, last = run.at(-1)!;
    if (run.length === 1) return day(first);
    if (locale === "zh-Hans") return first.slice(0, 7) === last.slice(0, 7) ? `${day(first).replace(/日$/, "")}–${Number(last.slice(8))}日` : `${day(first)} – ${day(last)}`;
    return day(first).split(" ")[1] === day(last).split(" ")[1] ? `${day(first).split(" ")[0]}–${day(last)}` : `${day(first)} – ${day(last)}`;
  });
}

// ---------- spatial reference (fields beyond the shared contract) ----------
type Rect = [number, number, number, number];
type ZoneRef = ProjectSpatialReference["layout"]["zones"][number] & { directionFromEntrance?: string; rooms?: string[]; kind?: string };
export type SpatialExtras = ProjectSpatialReference & {
  property?: { address?: string; level?: number | string; occupancyExtent?: string; approximateAreaM2?: number };
  layout: ProjectSpatialReference["layout"] & { zones: ZoneRef[]; entrance?: { label?: string; referenceBoard?: string; position?: [number, number] }; boardMarkers?: Record<string, [number, number]>; boardColours?: Record<string, string> };
};

// ---------- report shape ----------
/**
 * `recoveredKwh`: energy in `kwh` that meters sent late, after being offline (0 on a normal day). `recoveredFrom`: the
 * meters that sent it, largest first, so the reader is told which meter was offline. Absent on a normal day and on
 * reports saved before it was kept.
 */
export type ReportDay = { date: string; dow: string; kwh: number; dayType: AnalysisDay["dayType"]; holidayName?: string | undefined; complete: boolean; recoveredKwh: number; recoveredFrom?: ReportLateMeter[] | undefined };
/** A meter that was offline and sent `kwh` late, when it came back, for one day. `id` links to the meter. */
export type ReportLateMeter = { name: string; kwh: number; id?: string | undefined };
/**
 * `area` is the plain place name ("Office Area") when the zone matches a space. `points` is the zone's outline when the
 * layout draws it as a free shape (an L-shaped block) and the saved points are usable; `rect` is then its bounding box.
 */
export type ReportZone = { key: string; label: string; area: string | null; board: string; rect: Rect | null; points?: Array<[number, number]>; subgroup: boolean; parentRoom: string | null; equipment: string | null; direction: string | null; rooms: string[]; circuitKeys: string[]; monthKwh: number; periodKwh: number; share: number; alwaysOn: boolean; colour: string };
export type ReportCircuit = {
  /** Plain name for readers ("Office area lights"); `code` is the panel's own name ("DB1 L1 Light"), shown only as detail. */
  key: string; name: string; code: string; codes: string[]; label: string; board: string; zone: string | null; category: AnalysisCategory | "overall"; meterIds: string[];
  weekdayPerDay: number | null; weekendPerDay: number | null; periodKwh: number; monthKwh: number; monthCost: number | null; share: number;
  /** Average kWh per hour in weekday operating hours and in all other hours. */
  openBase: number | null; closedBase: number | null; ratio: number | null; hours: number;
  gapDays: number; finding: string;
  /** Extra kWh a day still used after closing (after lights-off time, for lights-on hours), and for lights-on hours before lights-on time. */
  eveningKwh: number | null; earlyKwh: number | null; flat: boolean; colour: string;
  /**
   * Days with every hour's readings. A usual day comes only from these: with none, there are not enough readings, so
   * the weekday and weekend figures are null and nothing is estimated for the month.
   */
  fullDays: number;
  /** Meant to run day and night (emergency lighting): always on by design, never a saving or a problem. */
  alwaysOnByDesign: boolean;
};
export type ProfileNote = { hour: number; kw: number; text: string; place: "left" | "below" | "above-left" | "above-right" };
/** One group in reading order, with its total for the dates and its share of the group above it. */
export type ReportGroupRow = { key: string; name: string; depth: number; kwh: number; share: number; parent: string; meters: string[]; singleMeter: boolean };
export type { BreakdownRow, ProfileLine };
/** The meters filed by what they serve. The electrical panel is only a detail; a floor layout is only a drawing. */
export type ReportGroups = {
  /** "Block 264F 40% · Block 264E 38% · Common area 22% — biggest single group: Entrance". */
  summary: string;
  /**
   * The top-level groups, largest first; `monthKwh` is their part of the 30-day estimate, `colour` follows the name and
   * `pct` is the breakdown's whole percentage of the site.
   */
  top: Array<{ key: string; name: string; kwh: number; share: number; pct: number; monthKwh: number; colour: string }>;
  rows: ReportGroupRow[];
  /**
   * The most specific group that uses the most, whether one meter measures all of it, its share of the whole site and
   * the group it sits in (null for a top-level group).
   */
  biggest: { name: string; singleMeter: boolean; share: number; parent: string | null } | null;
  /** What the main meter recorded that no sub-meter explains. */
  unmeteredKwh: number;
  /**
   * Where the energy goes: the top-level groups in their saved order, each opening into the groups inside it and those
   * into their meters, with kWh on an average day and the share of the whole site (see group-insights.ts).
   */
  breakdown: BreakdownRow[];
};
/**
 * Two or more top-level groups of the same kind (two blocks) side by side: the groups found in every one of them,
 * matched by name, in kWh on an average day. `diff` says, for two, which uses more and by how much.
 */
export type ReportBlocks = { heading: string; intro: string; caption: string; groups: Array<{ key: string; name: string }>; rows: Array<{ name: string; perDay: number[]; diff: string; total: boolean }> };
/** kWh per light point a day, for the meters with a number of lights recorded, and their groups (rows with `kind` "group"). */
export type ReportPerLight = { heading: string; intro: string; note: string; rows: Array<{ kind: "meter" | "group"; name: string; group: string; lights: number; perDay: number | null; perLight: number | null }> };
/** Meters that used nothing in the dates, in one plain line each ("Pavilion fan: no use from 4–10 Nov"). Never a fault. */
export type ReportNoUse = { heading: string; items: string[]; note: string };
/**
 * What the Overview headline is about, the same in every language (the headline itself is translated). Lights-on
 * sites use "daytime" (notable use while the lights should be off) or "night" (no lights left on in the daytime).
 */
export type HeadlineTopic = "always-on" | "after-hours" | "working-hours" | "daytime" | "night";
/** Which lights were on in the daytime, and when; see SiteReport.daytime. */
export type ReportDaytime = {
  heading: string;
  /** The heading over the same list when no lights were left on, naming the share it explains: "Where that 1% came from". */
  cameFrom: string;
  items: string[]; more: string | null; none: string | null; alwaysOn: string | null; rule: string;
  /**
   * The same lights as a bar chart for the Overview: the listed ones largest first, then everything else together
   * ("Other lights"), so the bars add up to the whole daytime use. `kwh` sizes each bar; `value` is its label.
   */
  bars: ReportDaytimeBar[];
};
export type ReportDaytimeBar = { name: string; when: string; value: string; kwh: number; other: boolean };
/** How many meters the daytime list names before counting the rest ("and 2 more"); a lone extra one is named too. */
export const DAYTIME_LISTED = 3;
export type SiteReport = {
  /** The language every sentence of this report is written in. */
  locale: EnergyIqLocale;
  /** What the site's hours mean: opening hours, or lights-on hours for lighting that should run at night. */
  hoursMeaning: HoursMeaning;
  /** "office", "campus" or "site": fixed English values used by code; the prose uses the reader's word. */
  projectName: string; siteWord: string; timezone: string; tzLabel: string; from: string; to: string; dayCount: number; generatedAt: string;
  currency: string; rate: number | null; rateLabel: string | null;
  masthead: { site: string; detail: string; period: string; periodNote: string };
  title: { before: string; emphasis: string }; lede: string;
  /** One plain money sentence for the Overview heading. */
  headline: string;
  /**
   * The site's average day (complete days only; a week of five weekdays and two weekend days for opening hours) and its
   * cost, with the sentence the Overview leads with: "Uses about 47 kWh a day (about S$13)". Null with no complete day.
   */
  averageDay: { kwh: number; cost: number | null; text: string } | null;
  headlineTopic: HeadlineTopic;
  keyFigures: Array<{ value: string; label: string }>;
  profile: { intro: string; zones: Array<{ heading: string; text: string }>; caption: string; hasMap: boolean };
  /** Null for readings saved before groups existed: the report then reads by floor-layout zone, as it used to. */
  groups: ReportGroups | null;
  reference: SpatialExtras | null;
  zones: ReportZone[]; circuits: ReportCircuit[];
  estimate: { monthKwh: number; monthCost: number | null; intro: string; comparison: string; spaceCaption: string; loadCaption: string; note: string };
  /** `byDesignKw`: the steady draw of meters always on by design, left out wherever the always-on level is read as something to cut. */
  benchmark: { days: ReportDay[]; weekdayAvg: number | null; weekendAvg: number | null; baseKw: number | null; baseDayKwh: number | null; byDesignKw: number; intro: string; caption: string; closeToWeekend: boolean; rows: Array<{ label: string; rate: string; perDay: string; perMonth: string; cost: string; hot: boolean }>; outro: string };
  /** `lines`: lights-on hours with groups only, the average day as one line per group (group-insights.ts), each with its colour. */
  pattern: { hours: number[]; openFrom: number; openTo: number; notes: ProfileNote[]; intro: string; cause: string | null; caption: string; weekdayCount: number; lines?: Array<ProfileLine & { colour: string }> | undefined } | null;
  screening: { intro: string; rows: Array<{ label: string; code: string; open: string; closed: string; finding: string }>; callout: string; note: string };
  /** The days that used clearly more or less than a usual day of the same kind, and the meters behind each. */
  standout: StandoutReport;
  /**
   * Lights-on hours only: the meters that used power in the daytime, largest first, each with its usual daytime hours,
   * its days and its kWh ("Driveway lamp: on 7–9 am on 3 days, 0.4 kWh"); a few are named and the rest counted.
   * `alwaysOn` says which meters are always on by design and left out; `rule` is the 20-minute allowance.
   */
  daytime: ReportDaytime | null;
  /** Alike top-level groups side by side, group for group; null when no two top-level groups are alike. */
  blocks: ReportBlocks | null;
  /** Energy per light; null when no meter has a number of lights recorded. */
  perLight: ReportPerLight | null;
  /** Meters with no use at all in the dates; null when every meter used something. */
  noUse: ReportNoUse | null;
  footer: { left: string; right: string };
};

// Tuya reference colours: ink, brand orange, steel, slate, amber for display equipment.
export const REPORT_COLOURS = { ink: "#1C2530", ember: "#FF4E16", emberSoft: "#FFB59B", slate: "#9AA7B4", slateSoft: "#CBD3DA", steel: "#1F4E63", fog: "#F4F3F0", line: "#E3E1DC", muted: "#6B7480", amber: "#F2A50C", bronze: "#C77800" };
// Colour follows the zone (sorted by name), never its size.
const ZONE_PALETTE = [REPORT_COLOURS.steel, REPORT_COLOURS.ember, REPORT_COLOURS.amber, "#6B4E9B", "#3E8E7E", "#B3446C"];
const LOAD_PALETTE = [REPORT_COLOURS.ember, REPORT_COLOURS.amber, REPORT_COLOURS.bronze, REPORT_COLOURS.steel, REPORT_COLOURS.slate, "#6B4E9B", "#3E8E7E", "#B3446C"];
/** One colour per line of the average day by group, in the lines' order; distinct enough to tell apart side by side. */
export const LINE_PALETTE = [REPORT_COLOURS.steel, REPORT_COLOURS.ember, REPORT_COLOURS.amber, "#3E8E7E", "#6B4E9B", "#B3446C", REPORT_COLOURS.bronze, REPORT_COLOURS.slate];
export const SCREEN_PCT = 0.3;
export const SCREEN_KWH = 0.15;

// ---------- readings ----------
type Cells = Map<string, number>; // "date|hour" → kWh for complete hours
const cellKey = (date: string, hour: number) => `${date}|${hour}`;
function completeCells(series: TrendSeries | null | undefined, dates: Set<string>): Cells {
  const cells: Cells = new Map();
  for (const cell of series?.cells ?? []) if (dates.has(cell[0]) && cell[2] != null && cell[3] >= series!.expectedMinutesPerHour && cell[4] === 0) cells.set(cellKey(cell[0], cell[1]), cell[2]);
  return cells;
}
/** Hour cells of several meters added together, kept only where every meter has a complete reading. */
function sumCells(parts: Cells[]): Cells {
  const [first, ...rest] = parts;
  const out: Cells = new Map();
  if (!first) return out;
  for (const [key, value] of first) {
    let total = value, ok = true;
    for (const part of rest) { const other = part.get(key); if (other === undefined) { ok = false; break; } total += other; }
    if (ok) out.set(key, total);
  }
  return out;
}
/**
 * For each day, the meters that sent energy late after being offline, largest first. Only meters that count in the
 * official total, as the day's total does; every meter when none is marked official. Amounts under 0.05 kWh are left
 * out: they are rounding, not an outage worth naming. Pass the site and its spaces: the whole-site readings carry a
 * meter's own hours only for meters placed on the site itself, so a meter in a block has them in that block's readings.
 */
export function lateMetersByDay(scopes: ScopeData | readonly ScopeData[], usedNowAndThen: ReadonlySet<string> = new Set()): Map<string, ReportLateMeter[]> {
  const seen = new Set<string>();
  const read = (Array.isArray(scopes) ? scopes : [scopes] as readonly ScopeData[]).flatMap(scope => scope.meters)
    .filter(meter => meter.series && !seen.has(meter.id) && !!seen.add(meter.id));
  const meters = read.some(meter => meter.official) ? read.filter(meter => meter.official) : read;
  const byDay = new Map<string, ReportLateMeter[]>();
  for (const meter of meters) {
    const late = new Map<string, number>();
    for (const cell of meter.series!.cells) if (cell[5]) late.set(cell[0], (late.get(cell[0]) ?? 0) + cell[5]);
    // A meter used only now and then sends its use when it next reports: that is ordinary use, not an outage.
    if (usedNowAndThen.has(meter.id)) continue;
    for (const [date, kwh] of late) if (kwh >= 0.05) byDay.set(date, [...byDay.get(date) ?? [], { name: meter.name, kwh, id: meter.id }]);
  }
  for (const list of byDay.values()) list.sort((a, b) => b.kwh - a.kwh || a.name.localeCompare(b.name));
  return byDay;
}
const periodSum = (series: TrendSeries | null | undefined, dates: Set<string>) =>(series?.cells ?? []).reduce((sum, cell) => dates.has(cell[0]) && cell[2] != null ? sum + cell[2] : sum, 0);

/** "LED Display 3" → "LED Display": the name without the number at its end. */
function withoutTrailingNumber(name: string) {
  let end = name.length;
  while (end > 0 && name.charCodeAt(end - 1) >= 48 && name.charCodeAt(end - 1) <= 57) end -= 1;
  return name.slice(0, end).trim();
}

/** Official circuits across the spaces; channels with the same board, type and name apart from a number become one row ("LED Display ×3"). */
function officialCircuits(data: AnalysisData, locale: EnergyIqLocale): Array<{ key: string; name: string; code: string; board: string; space: string; category: AnalysisCategory | "overall"; meters: ScopeMeter[]; byDesign: boolean }> {
  const t = modelText(locale);
  const sources = data.current.spaces.length ? data.current.spaces : [data.current.project];
  const seen = new Set<string>();
  const byDesign = alwaysOnByDesignIds(data);
  const groups = new Map<string, { key: string; name: string; board: string; space: string; category: AnalysisCategory | "overall"; meters: ScopeMeter[]; short?: boolean; byDesign: boolean }>();
  for (const space of sources) for (const meter of space.meters) {
    if (!meter.official || meter.category === "overall" || !meter.series || seen.has(meter.id)) continue;
    seen.add(meter.id);
    // Someone gave this meter a short name, or said it is meant to run day and night: it is a line of its own under its
    // own name, its full label the detail, so an always-on meter is never mixed with ones that should switch off.
    if (meter.fullName || byDesign.has(meter.id)) { groups.set(`short|${meter.id}`, { key: meter.id, name: meter.name, board: meter.location, space: space.name, category: meter.category, meters: [meter], short: true, byDesign: byDesign.has(meter.id) }); continue; }
    const stem = withoutTrailingNumber(meter.name);
    const key = `${meter.location}|${meter.category}|${stem}`;
    const group = groups.get(key) ?? { key: meter.id, name: stem, board: meter.location, space: space.name, category: meter.category, meters: [], byDesign: false };
    group.meters.push(meter);
    groups.set(key, group);
  }
  const list = [...groups.values()].map(group => group.short
    ? { ...group, code: group.meters[0]!.fullName ?? group.name }
    : { ...group, code: group.meters.length === 1 ? group.meters[0]!.name : `${group.name} 1–${group.meters.length}`, name: plainName(group, sources.length > 1, locale) });
  // Two circuits with the same plain name (two lighting boards in one area) keep their panel names apart.
  return list.map(group => list.filter(other => other.name === group.name).length > 1 ? { ...group, name: t("circuit.withCode", { name: group.name, code: group.code }) } : group);
}

/** Everyday words, keeping acronyms such as LED or TV. */
const everyday = (text: string) => text.split(/\s+/).map(word => /^[A-Z0-9]{2,}$/.test(word) ? word : word.toLowerCase()).join(" ");
/** "Space 1 - Office Area" → "Office Area". */
export const areaName = (space: string) => space.replace(/^space\s*\d+\s*[-–:]\s*/i, "").trim();
/**
 * What a circuit feeds, in words a new user understands: "Office area lights", "Shared area equipment & sockets",
 * "3 LED displays". Panel codes such as "DB1 L1 Light" mean nothing to someone new, so they only appear as detail.
 * Area and meter names come from the project as written; English lowers them to everyday words.
 */
function plainName(group: { name: string; space: string; category: AnalysisCategory | "overall"; meters: ScopeMeter[] }, byArea: boolean, locale: EnergyIqLocale) {
  const t = modelText(locale), en = locale === "en";
  const what = group.category === "light" || group.category === "load" || group.category === "aircon" ? group.category : null;
  if (what) return capitalise(byArea ? t(`circuit.${what}In`, { area: en ? everyday(areaName(group.space)) : areaName(group.space) }) : t(`circuit.${what}`));
  if (group.meters.length === 1) return group.meters[0]!.name;
  const stem = everyday(group.name);
  return t("circuit.many", { count: group.meters.length, things: en ? stem.endsWith("s") ? stem : `${stem}s` : group.name });
}
/** Socket, IT, kitchen and plug circuits feed equipment that may rightly stay on (fridges, servers), unlike lights or air-con. */
const isEquipment = (category: AnalysisCategory | "overall") => category === "load" || category === "it" || category === "kitchen" || category === "plug";
/** Plural names ("lights", "3 LED displays") take plural verbs. */
const isPlural = (circuit: { name: string; meterIds: string[] }) => circuit.meterIds.length > 1 || /s$/.test(circuit.name);

/** "half floor" on level 27 reads as "half of Level 27". */
function occupancyText(property: NonNullable<SpatialExtras["property"]>, t: T) {
  const level = property.level !== undefined ? t("level", { level: property.level }) : null;
  const extent = property.occupancyExtent?.trim();
  if (extent && level) return /^half/i.test(extent) ? t("occupancy.half", { level }) : t("occupancy.extent", { extent, level });
  return extent || level || "";
}
/** "6 Battery Road, Singapore" → "6 Battery Road". Done by hand rather than with a regular expression that could crawl on long input. */
function street(address: string) {
  const word = "singapore";
  if (address.slice(-word.length).toLowerCase() !== word) return address;
  const rest = address.slice(0, -word.length).trimEnd();
  return rest.endsWith(",") ? rest.slice(0, -1) : rest;
}

// ---------- the report ----------
export function buildSiteReport(data: AnalysisData, referenceInput: ProjectSpatialReference | null, generatedAt = new Date().toISOString(), locale: EnergyIqLocale = "en"): SiteReport {
  // A daily report covers one day: its sentences say "on this day" rather than "over 1 days".
  const oneDay = data.current.project.dates.length === 1;
  const t = modelText(locale, oneDay), en = locale === "en";
  const list = (items: string[]) => listText(items, locale);
  const count = (n: number) => numberWord(n, locale);
  const paragraph = (parts: string[]) => sentences(parts, locale);
  // English lowers plain names inside a sentence and says "the 3 LED displays"; other languages keep names as written.
  const inl = (name: string) => en ? inline(name) : name;
  const theName = (name: string) => en ? `${/^\d/.test(name) ? "the " : ""}${inline(name)}` : name;
  const reference = referenceInput as SpatialExtras | null;
  // A meter marked "not in use", or idle when the readings were loaded, is expected to be silent: the days and hours it
  // misses still count as complete.
  const project = withMetersInUse(data.current.project, silentByDesignIds(data), data.current.spaces, idleMeterIds(data));
  const dates = project.dates;
  const dateSet = new Set(dates);
  const days = scopeDays(project, data.holidays);
  // Lights-on hours: lighting that should run at night, so use outside the hours is daytime use, on every day.
  const meaning: HoursMeaning = data.hoursMeaning ?? "opening";
  const lighting = meaning === "lights_on";
  const lt = hoursText(locale, meaning, oneDay);
  const hours = effectiveHours(data.openingHours, meaning);
  const hoursPublished = hours === data.openingHours;
  const dayOf = new Map(days.map(day => [day.date, day]));
  const dayTypeOf = (date: string) => dayOf.get(date)?.dayType ?? localDayType(date, data.holidays).dayType;
  // Hours belong to the day they start on: weekday opening hours, or the lights-on hours of every day.
  const isOpen = (date: string, hour: number) => { const start = openWindowStart(hours, date, hour); return start !== null && (lighting || dayTypeOf(start) === "weekday"); };
  const openRange = openingWindow(hours, lighting);
  const currency = project.cost?.currency ?? "SGD";
  const rate = project.cost && project.usageKwh ? project.cost.amount / project.usageKwh : null;
  const rateLabel = rate == null ? null : t(project.cost?.note.includes("before tax") ? "rate.beforeGst" : project.cost?.note.includes("incl. tax") ? "rate.inclGst" : "rate.plain", { rate: moneyText(rate, currency, 4) });
  const cost = (kwh: number) => rate == null ? null : kwh * rate;
  const money = (value: number | null, digits = 0) => value == null ? "—" : moneyText(value, currency, digits);
  const siteWord = /school|poly|campus|college|universit/i.test(data.projectName) ? "campus" : /office/i.test(data.projectName) ? "office" : "site";
  const site = t(`site.${siteWord}`);
  const siteName = t(new RegExp(`\\b${siteWord}\\b`, "i").test(data.projectName) ? "siteName.named" : "siteName.withWord", { name: data.projectName, site });
  const tzLabel = data.timezone === "Asia/Singapore" ? "SGT" : data.timezone;
  const totalKwh = project.usageKwh ?? periodSum(project.total, dateSet);
  // A daily report whose readings did not all arrive says so up front, so nobody reads part of a day as the whole day.
  const received = (project.total?.cells ?? []).some(cell => dateSet.has(cell[0]) && (cell[2] != null || cell[3] > 0));
  const noReadings = oneDay && !received;
  const partDay = oneDay && received && !days[0]?.complete;

  // Days, averages and base load. Public holidays count with weekends as closed days.
  const usedNowAndThen = new Set(data.occasionalUse ?? []);
  const lateFrom = lateMetersByDay([project, ...data.current.spaces], usedNowAndThen);
  // What meters used only now and then sent after a quiet spell is ordinary use: it stays in the day's total, but it
  // is not energy sent late after an outage.
  const ordinaryLate = usedNowAndThen.size ? lateMetersByDay([project, ...data.current.spaces].map(scope => ({ ...scope, meters: scope.meters.filter(meter => usedNowAndThen.has(meter.id)).map(meter => ({ ...meter, official: true })) }))) : new Map<string, ReportLateMeter[]>();
  const reportDays: ReportDay[] = days.map(day => {
    const ordinary = (ordinaryLate.get(day.date) ?? []).reduce((sum, meter) => sum + meter.kwh, 0);
    const recoveredKwh = Math.max(0, day.recoveredKwh - ordinary);
    const from = recoveredKwh > 0 ? lateFrom.get(day.date) ?? [] : [];
    return { date: day.date, dow: weekdayOf(day.date, locale), kwh: day.totalKwh, dayType: day.dayType, holidayName: day.holidayName, complete: day.complete, recoveredKwh, ...(from.length ? { recoveredFrom: from } : {}) };
  });
  const weekdayAvg = mean(days.filter(day => day.complete && day.dayType === "weekday").map(day => day.totalKwh));
  const weekendAvg = mean(days.filter(day => day.complete && day.dayType !== "weekday").map(day => day.totalKwh));
  // The always-on level comes from the quiet hours: 00:00–06:00, or the daytime for lights-on hours.
  const baseKw = alwaysOnKw(project, quietHours(data.openingHours, meaning));
  const baseDayKwh = baseKw == null ? null : baseKw * 24;
  const readingHours = (project.total?.cells ?? []).filter(cell => dateSet.has(cell[0]) && cell[2] != null).length;
  const baseShare = baseKw != null && totalKwh > 0 ? Math.min(1, baseKw * readingHours / totalKwh) : null;
  // Meters always on by design (emergency lighting) are part of that level, but never the problem it points at: the
  // stories about what never switches off use what is left once they are taken out. With none marked, nothing changes.
  const byDesignKw = alwaysOnByDesignKw(data, quietHours(data.openingHours, meaning));
  const cutKw = baseKw == null ? null : Math.max(0, baseKw - byDesignKw);
  const cutShare = cutKw != null && totalKwh > 0 ? Math.min(1, cutKw * readingHours / totalKwh) : null;
  const buckets = timeBuckets(project, days, data.openingHours, meaning);
  // Lights-on hours: daytime use leaves out meters always on by design and allows 20 minutes at each end (daytime-use.ts).
  const daytime: DaytimeUse | null = lighting ? daytimeUse(data, project) : null;
  const closedKwh = daytime ? daytime.kwh : buckets.closedKwh;
  // A part day misses some hours, often the evening's, which would skew the share used outside the hours (a lit estate
  // would look as if it ran in the daytime): it is not worked out, and the lede and headline say nothing about it.
  const closedShare = partDay ? null : daytime ? daytime.share : buckets.total > 0 ? buckets.closedKwh / buckets.total : null;
  const daytimeNotable = lighting && closedShare != null && closedShare >= DAYTIME_NOTABLE_SHARE;
  // When the lights ran as they should, the sentence names the share and the daytime hours ("only 1% … between 7 am and
  // 7 pm"), so a new reader sees what was checked; a share that rounds to 0% reads "almost no electricity (less than 1%)".
  const nightFigures = closedShare == null ? null : { pct: pctText(closedShare), between: hourBetween(openRange.to, openRange.from, locale) };
  const nightNone = closedShare != null && closedShare < 0.005;

  // Circuits, largest first
  const weekdayDates = days.filter(day => day.dayType === "weekday").map(day => day.date);
  const zonesRef = reference?.layout.zones ?? [];
  // A zone claims its panel and any meter locations it names. Sites that file
  // meters by area rather than by panel would otherwise match nothing the moment
  // an area is renamed, and every zone would hold no circuits while still
  // drawing on the plan — which reads as a site that used no electricity.
  const zoneForBoard = new Map(zonesRef.flatMap(zone =>
    [zone.referenceBoard, ...(zone.meterLocations ?? [])].filter(Boolean).map(board => [board, zone.id] as const)));
  // A colour chosen for one area in the floor plan editor wins over its board's colour.
  const validColour = (value: unknown) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
  const chosenColour = (board: string) => { const value = reference?.layout.boardColours?.[board]; return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined; };
  const zoneName = (id: string) => id.length <= 2 ? t("zone.name", { id }) : id;
  const raw = officialCircuits(data, locale).map(group => {
    const perMeter = group.meters.map(meter => completeCells(meter.series, dateSet));
    const cells = sumCells(perMeter);
    const daily = (date: string) => {
      let total = 0;
      for (let hour = 0; hour < 24; hour += 1) { const value = cells.get(cellKey(date, hour)); if (value === undefined) return null; total += value; }
      return total;
    };
    // A usual day comes only from days with every hour's readings. A meter that read for part of a day and then went
    // quiet has no usual day: nothing is scaled up from the hours it did send, and the report says so instead.
    const dailyValues = dates.map(date => ({ date, kwh: daily(date) }));
    const fullDays = dailyValues.filter(item => item.kwh != null).length;
    const weekdayPerDay = mean(dailyValues.filter(item => item.kwh != null && dayOf.get(item.date)?.dayType === "weekday").map(item => item.kwh!));
    const weekendPerDay = mean(dailyValues.filter(item => item.kwh != null && dayOf.get(item.date)?.dayType !== "weekday").map(item => item.kwh!));
    const monthKwh = fullDays ? (weekdayPerDay ?? weekendPerDay ?? 0) * 30 * 5 / 7 + (weekendPerDay ?? weekdayPerDay ?? 0) * 30 * 2 / 7 : 0;
    const periodKwh = group.meters.reduce((sum, meter) => sum + periodSum(meter.series, dateSet), 0);
    const open: number[] = [], closed: number[] = [];
    for (const [key, value] of cells) { const [date, hour] = key.split("|"); (isOpen(date!, Number(hour)) ? open : closed).push(value); }
    return { ...group, cells, perMeter, weekdayPerDay, weekendPerDay, monthKwh, fullDays, periodKwh, openBase: mean(open), closedBase: mean(closed), zone: zoneForBoard.get(group.board) ?? null, gapDays: dailyValues.filter(item => item.kwh == null).length };
  }).sort((a, b) => b.monthKwh - a.monthKwh);
  const monthKwh = raw.reduce((sum, circuit) => sum + circuit.monthKwh, 0);
  const monthCost = cost(monthKwh);
  // A month can only be estimated from meters with at least one full day of readings.
  const estimated = raw.some(circuit => circuit.weekdayPerDay != null || circuit.weekendPerDay != null);
  // Meters that sent nothing at all on a daily report's day (every one, on a day with no readings); meters marked not
  // in use are meant to be silent.
  const offIds = notInUseIds(data);
  const quietMeters = partDay || noReadings ? raw.flatMap(circuit => circuit.meters).filter(meter => !offIds.has(meter.id) && !meter.series?.cells.some(cell => dateSet.has(cell[0]) && (cell[2] != null || cell[3] > 0))) : [];
  // A meter that was online and only using nothing when the readings were loaded (AnalysisData.idleWhenQuiet) sent
  // nothing because it had nothing to send: said so, in Data availability's words, rather than that it went silent.
  const idleIds = new Set(data.idleWhenQuiet ?? []);
  const silent = quietMeters.filter(meter => !idleIds.has(meter.id)).map(meter => meter.name);
  const idleNames = quietMeters.filter(meter => idleIds.has(meter.id)).map(meter => meter.name);
  const circuits: ReportCircuit[] = raw.map((circuit, index) => {
    // Lights run every night, so every day counts for switching on and off on time.
    const screen = screenCircuit(circuit, { dates, weekdayDates: lighting ? dates : weekdayDates, isOpen, openRange, locale, meaning, allowance: lighting ? (date, hour) => allowedShare(hours, date, hour) : null });
    return {
      key: circuit.key, name: circuit.name, code: circuit.code, codes: circuit.meters.map(meter => meter.name), label: circuit.zone ? t("circuit.inZone", { name: circuit.name, zone: zoneName(circuit.zone) }) : circuit.name, board: circuit.board, zone: circuit.zone, category: circuit.category, meterIds: circuit.meters.map(meter => meter.id),
      weekdayPerDay: circuit.weekdayPerDay, weekendPerDay: circuit.weekendPerDay, periodKwh: circuit.periodKwh, monthKwh: circuit.monthKwh,
      monthCost: circuit.weekdayPerDay == null && circuit.weekendPerDay == null ? null : cost(circuit.monthKwh),
      share: monthKwh > 0 ? circuit.monthKwh / monthKwh : 0, openBase: circuit.openBase, closedBase: circuit.closedBase,
      ratio: circuit.openBase && circuit.closedBase != null ? circuit.closedBase / circuit.openBase : null, hours: circuit.cells.size, gapDays: circuit.gapDays,
      // Brand orange for the largest load, then a fixed order, as in the reference report; every slice is also labelled.
      finding: screen.finding, eveningKwh: screen.eveningKwh, earlyKwh: screen.earlyKwh, flat: screen.flat, colour: LOAD_PALETTE[index % LOAD_PALETTE.length]!,
      fullDays: circuit.fullDays, alwaysOnByDesign: circuit.byDesign,
    };
  });
  const circuitName = (key: string) => circuits.find(circuit => circuit.key === key)!.name;

  // Zones: from the floor layout when there is one, else one per space.
  const zoneList: ReportZone[] = reference && zonesRef.length ? [...zonesRef].sort((a, b) => a.id.localeCompare(b.id)).map((zone, index) => {
    const own = circuits.filter(circuit => circuit.zone === zone.id);
    const rooms = zone.rooms?.length ? zone.rooms : reference.layout.rooms.filter(room => room.zone === zone.id).map(room => room.name);
    const areas = [...new Set(raw.filter(circuit => circuit.zone === zone.id).map(circuit => areaName(circuit.space)))];
    return { key: zone.id, label: zoneName(zone.id), area: zone.independentSpace === false ? zone.equipment ?? null : areas.length === 1 && data.current.spaces.length > 1 ? areas[0]! : null, board: zone.referenceBoard, rect: (zone.rect as Rect | undefined) ?? null, ...(zone.rect && polygonOf(zone.points, zone.rect) ? { points: polygonOf(zone.points, zone.rect)! } : {}), subgroup: zone.independentSpace === false, parentRoom: zone.physicalParentRoom ?? null, equipment: zone.equipment ?? null,
      direction: zone.directionFromEntrance ?? null, rooms, circuitKeys: own.map(circuit => circuit.key), monthKwh: own.reduce((sum, circuit) => sum + circuit.monthKwh, 0), periodKwh: own.reduce((sum, circuit) => sum + circuit.periodKwh, 0),
      share: 0, alwaysOn: own.length > 0 && own.every(circuit => circuit.flat), colour: validColour((zone as { colour?: unknown }).colour) ?? chosenColour(zone.referenceBoard) ?? ZONE_PALETTE[index % ZONE_PALETTE.length]! };
  }) : spacesAsZones(raw.map((circuit, index) => ({ space: circuit.space, circuit: circuits[index]! })));
  // With no month estimated (no meter has a full day of readings), locations are weighed by what they measured instead.
  const zoneKwh = (zone: ReportZone) => estimated ? zone.monthKwh : zone.periodKwh;
  const zoneTotal = zoneList.reduce((sum, zone) => sum + zoneKwh(zone), 0);
  for (const zone of zoneList) zone.share = zoneTotal > 0 ? zoneKwh(zone) / zoneTotal : 0;
  const zones = zoneList.filter(zone => zoneKwh(zone) > 0 || zone.rect);
  const parentZone = (zone: ReportZone) => zones.find(item => !item.subgroup && zone.parentRoom && item.rooms.includes(zone.parentRoom));
  // Groups: the meters filed by what they serve. When the readings carry them, the profile, the shares and the
  // comparison follow the groups, wherever each meter is wired from; a floor layout is then only a drawing.
  const groupTree = analysisGroupTree(data, t("group.unmetered"));
  // The average day: every complete day for lights-on hours, a week of five weekdays and two weekend days otherwise
  // (averageFullDay, which the Portfolio uses too).
  const averageDayKwh = averageFullDay(days, meaning);
  const averageDayCost = averageDayKwh == null ? null : cost(averageDayKwh);
  const averageDay = averageDayKwh == null ? null : { kwh: averageDayKwh, cost: averageDayCost,
    text: t(averageDayCost != null ? "avgDay.cost" : "avgDay.plain", { kwh: kwhText(averageDayKwh), cost: averageDayCost != null ? money(averageDayCost, averageDayCost < 10 ? 2 : 0) : "" }) };
  const groups = groupTree ? reportGroups(groupTree, raw.reduce((sum, circuit) => sum + circuit.monthKwh, 0), t, averageDayKwh) : null;

  // ---------- masthead, title, key figures ----------
  const property = reference?.property;
  const place = [property?.address ? street(property.address) : null, property?.level !== undefined ? t("level", { level: property.level }) : null].filter(Boolean).join(", ");
  const periodText = dates.length ? formatPeriod(dates[0]!, dates.at(-1)!, locale) : "";
  const circuitCount = circuits.reduce((sum, circuit) => sum + circuit.meterIds.length, 0);
  const coverage = project.coverage;
  // No readings at all: meters online and only using nothing had nothing to send (said so, never "check them"); the
  // rest, if any, are to check.
  const noneLede = !idleNames.length ? t("day.none.lede")
    : !silent.length ? t(idleNames.length === 1 ? "day.none.ledeIdle.one" : "day.none.ledeIdle.other", { names: list(idleNames), count: idleNames.length })
    : paragraph([t("day.none.lede"), t(silent.length === 1 ? "day.missing.silent.one" : "day.missing.silent.other", { names: list(silent) }), t(idleNames.length === 1 ? "day.missing.idle.one" : "day.missing.idle.other", { names: list(idleNames) })]);
  const lede = noReadings ? noneLede : paragraph([
    t(circuitCount === 1 ? "lede.drew.one" : "lede.drew.other", { days: dates.length, site, kwh: kwhText(totalKwh), count: circuitCount }),
    // Lights-on hours: night use is the point, so only notable daytime use is a finding.
    lighting ? closedShare == null ? "" : daytimeNotable ? t("lights.lede.daytime", { pct: pctText(closedShare) }) : t(nightNone ? "lights.lede.nightNone" : "lights.lede.night", nightFigures!)
      : baseKw != null && cutShare != null && cutShare >= 0.5 ? t("lede.idles", { kw: kwText(baseKw), day: kwhText(baseKw * 24) })
      : closedShare == null ? ""
      : closedShare >= 0.4 ? t("lede.closed", { pct: pctText(closedShare), site })
      : t("lede.working"),
    partDay ? coverage != null && coverage < 100 ? t("day.missing.lede", { pct: pctText(coverage / 100) }) : t("day.missing.ledePlain") : "",
    silent.length ? t(silent.length === 1 ? "day.missing.silent.one" : "day.missing.silent.other", { names: list(silent) }) : "",
    idleNames.length ? t(idleNames.length === 1 ? "day.missing.idle.one" : "day.missing.idle.other", { names: list(idleNames) }) : "",
  ]);
  const keyFigures = [
    { value: kwhText(totalKwh), label: t("kf.total", { days: dates.length }) },
    { value: weekdayAvg != null && weekendAvg != null ? `${grouped(weekdayAvg)} / ${grouped(weekendAvg)}` : "—", label: t("kf.weekdayWeekend") },
    // A steady draw also in kWh a day, as the Tuya app shows it: 0.10 kW all day is about 2.4 kWh.
    { value: baseKw != null ? kwText(baseKw) : "—", label: baseKw == null ? t("kf.base") : baseShare != null ? t("kf.baseShare", { pct: pctText(baseShare), day: kwhText(baseKw * 24) }) : t("kf.baseDay", { day: kwhText(baseKw * 24) }) },
    { value: closedShare != null ? pctText(closedShare, 1) : "—", label: lt("kf.closed", { kwh: kwhText(closedKwh) }) },
  ];

  // ---------- 1. property profile ----------
  const boards = [...new Set(circuits.map(circuit => circuit.board).filter(Boolean))];
  const boardsText = t(boards.length === 1 ? "profile.boards.one" : "profile.boards.other", { count: count(boards.length) });
  const zonesText = t(zones.length === 1 ? "profile.zones.one" : "profile.zones.other", { count: count(zones.length) });
  const groupsIntro = groupTree && groups ? t(groupTree.meterCount === 1 ? "profile.groups.one" : "profile.groups.other", { count: groupTree.meterCount, groups: list(groups.top.map(group => t("group.share", { name: group.name, pct: `${group.pct}%` }))) }) : null;
  const profileIntro = property?.address
    ? paragraph([
      t("profile.occupies", { site: siteName, where: t(property.approximateAreaM2 ? "profile.whereArea" : "profile.where", { occupancy: occupancyText(property, t), street: street(property.address), m2: grouped(property.approximateAreaM2 ?? 0) }) }),
      groupsIntro ?? t(reference?.layout.entrance ? "profile.mappedEntrance" : "profile.mapped", { boards: boardsText, zones: zonesText }),
    ])
    : groupsIntro ?? t("profile.grouped", { boards: boardsText, zones: zonesText });
  const meteredAs = (zone: ReportZone) => zone.circuitKeys.length ? list(zone.circuitKeys.map(key => { const item = circuits.find(circuit => circuit.key === key)!; return t("metered.item", { name: inl(item.name), code: item.code }); })) : t("metered.none");
  // A room by its shown name: the stored one can carry a floor suffix ("Store (2)") that the reader never typed.
  const roomShown = (name: string) => { const room = reference?.layout.rooms.find(item => item.name === name); return room ? spatialRoomTitle(room) : name; };
  const direction = (value: string) => value === "left" || value === "right" ? t(`direction.${value}`) : value;
  const profileZones = groupTree ? groupProfile(groupTree, { t, list, paragraph, inl, pct: new Map((groups?.top ?? []).map(group => [group.key, group.pct])) }) : zones.map(zone => zone.subgroup
    ? { heading: t("zone.subHeading", { zone: zone.label, board: zone.board }), text: t(zone.parentRoom ? "zone.subText" : "zone.subTextNoRoom", {
      equipment: zone.equipment ? en ? zone.equipment.charAt(0).toLowerCase() + zone.equipment.slice(1) : zone.equipment : t("zone.equipment"),
      room: zone.parentRoom ? en ? roomShown(zone.parentRoom).toLowerCase() : roomShown(zone.parentRoom) : "", metered: meteredAs(zone), board: zone.board, zone: zone.label }) }
    : { heading: t(zone.direction ? "zone.headingDirection" : "zone.heading", { zone: zone.label, direction: zone.direction ? direction(zone.direction) : "", board: zone.board }),
      text: t(zone.rooms.length ? "zone.textRooms" : "zone.text", { rooms: list(zone.rooms.map(roomShown)), metered: meteredAs(zone) }) });
  const hasMap = !!reference && zones.some(zone => !zone.subgroup && zone.rect);
  const captionPlace = [data.projectName, place].filter(Boolean).join(", ");
  const profileCaption = t("profile.caption", { where: property?.occupancyExtent || property?.approximateAreaM2
    ? t("profile.captionWhere", { where: captionPlace, extras: [property?.occupancyExtent, property?.approximateAreaM2 ? `≈${grouped(property.approximateAreaM2)} m²` : null].filter(Boolean).join(", ") })
    : captionPlace });

  // ---------- 2. 30-day estimate ----------
  const ranked = [...zones].sort((a, b) => zoneKwh(b) - zoneKwh(a));
  const largest = circuits[0];
  const flatCircuit = circuits.find(circuit => circuit.flat && circuit !== largest);
  const cheaper = flatCircuit && circuits.find(circuit => circuit.monthKwh < flatCircuit.monthKwh && circuit.zone !== flatCircuit.zone && !circuit.flat);
  const plural = isPlural;
  // With groups, the ranking is by group: the biggest single group, never one circuit, is named.
  const biggestGroup = groups?.biggest;
  const comparison = paragraph([
    groups ? groups.top.length > 1 && groups.top[0]!.kwh > 0 ? t("cmp.hungriestGroup", { zone: groups.top[0]!.name, pct: `${groups.top[0]!.pct}%`, others: list(groups.top.slice(1).map(group => t("cmp.otherZone", { zone: group.name, pct: `${group.pct}%` }))) }) : ""
    // Shares of the month's energy, or of the energy measured when no month is estimated.
    : ranked.length > 1 ? t(estimated ? "cmp.hungriest" : "cmp.hungriestGroup", { zone: ranked[0]!.label, pct: pctText(ranked[0]!.share), others: list(ranked.slice(1).map(zone => t("cmp.otherZone", { zone: zone.label, pct: pctText(zone.share) }))) }) : "",
    groups ? biggestGroup && groups.breakdown.length > 1 ? t(biggestGroup.parent ? "cmp.biggestGroupIn" : "cmp.biggestGroup", { name: biggestGroup.name, parent: biggestGroup.parent ?? "", pct: pctText(biggestGroup.share) }) : ""
    : largest && estimated ? t(plural(largest) ? "cmp.largest.other" : "cmp.largest.one", { name: inl(largest.name), pct: pctText(largest.share), rest: flatCircuit?.monthCost != null
      ? t(plural(flatCircuit) ? "cmp.flat.other" : "cmp.flat.one", { name: theName(flatCircuit.label), cost: money(flatCircuit.monthCost), more: cheaper ? t("cmp.more", { name: inl(cheaper.label) }) : "" })
      : t("cmp.end") }) : "",
    groups && flatCircuit?.monthCost != null ? t(plural(flatCircuit) ? "cmp.flatAlone.other" : "cmp.flatAlone.one", { name: capitalise(theName(flatCircuit.label)), cost: money(flatCircuit.monthCost) }) : "",
  ]);
  const subgroupZones = zones.filter(zone => zone.subgroup);
  // Days every circuit misses (the edges of the data) are not gaps; name only circuits with extra missing days.
  const commonGap = Math.min(...circuits.map(circuit => circuit.gapDays));
  const gapCircuits = circuits.filter(circuit => circuit.gapDays > commonGap && circuit.gapDays < dates.length && circuit.fullDays > 0);
  // Meters with readings but not one full day: no usual day, so nothing is estimated for them.
  const thinCircuits = circuits.filter(circuit => circuit.fullDays === 0 && circuit.periodKwh > 0);
  const zoneBoard = (zone: ReportZone, withEquipment = false) => t(withEquipment && zone.equipment ? "caption.zoneBoardEquipment" : "caption.zoneBoard", { zone: zone.label, board: zone.board, equipment: zone.equipment ?? "" });
  const estimate = {
    monthKwh, monthCost,
    intro: estimated ? paragraph([t("est.intro", { kwh: kwhText(monthKwh) }), monthCost != null ? t("est.bill", { rate: rateLabel ?? "", cost: money(monthCost) }) : t("est.noRate")]) : t("est.none"),
    comparison,
    spaceCaption: groups ? t("caption.groupShares") : subgroupZones.length ? t("caption.split", {
      zones: list(subgroupZones.map(zone => zoneBoard(zone, true))),
      parents: list([...new Set(subgroupZones.map(zone => { const parent = parentZone(zone); return parent ? zoneBoard(parent) : t("caption.parentUnknown"); }))]),
    }) : t("caption.shares"),
    // Without an average day (no complete day, as on part of a day) the breakdown gives shares only.
    loadCaption: groups ? t(averageDayKwh == null ? "caption.breakdownShares" : "caption.breakdown") : largest ? t(plural(largest) ? "caption.largest.other" : "caption.largest.one", { name: capitalise(largest.name), rest: flatCircuit
      ? t(plural(flatCircuit) ? "caption.rank.other" : "caption.rank.one", { name: inl(flatCircuit.name), rank: en ? ordinal(circuits.indexOf(flatCircuit) + 1) : t("rank", { n: circuits.indexOf(flatCircuit) + 1 }) }) : "" }) : "",
    note: paragraph([
      t("note.method"),
      gapCircuits.length ? t(gapCircuits.length === 1 ? "note.gaps.one" : "note.gaps.other", { items: list(gapCircuits.map(circuit => t(circuit.gapDays === 1 ? "note.gapDays.one" : "note.gapDays.other", { name: inl(circuit.name), days: circuit.gapDays }))) }) : "",
      thinCircuits.length ? t(thinCircuits.length === 1 ? "note.notEnough.one" : "note.notEnough.other", { names: list(thinCircuits.map(circuit => inl(circuit.name))) }) : "",
      rate != null ? t("note.cost", { rate: rateLabel ?? "" }) : "",
    ]),
  };

  // ---------- 3. benchmark ----------
  // One day is not an average of anything: a one-day report shows the day itself and what never switches off.
  const benchWeekdayAvg = oneDay ? null : weekdayAvg;
  const benchWeekendAvg = oneDay ? null : weekendAvg;
  const closeToWeekend = baseDayKwh != null && benchWeekendAvg != null && Math.abs(benchWeekendAvg - baseDayKwh) / baseDayKwh <= 0.08;
  const baseMonthKwh = baseKw == null ? null : baseKw * 720;
  const baseMonthCost = baseMonthKwh == null ? null : cost(baseMonthKwh);
  // What never switches off and could: the always-on level without the meters always on by design.
  const cutMonthKwh = cutKw == null ? null : cutKw * 720;
  const cutMonthCost = cutMonthKwh == null ? null : cost(cutMonthKwh);
  const benchmarkRows = [
    benchWeekdayAvg != null ? { label: t("bench.weekday"), rate: t("bench.avg", { kw: kwText(benchWeekdayAvg / 24) }), perDay: kwhText(benchWeekdayAvg), perMonth: "—", cost: rate != null ? t("bench.perDay", { cost: money(benchWeekdayAvg * rate, 2) }) : "—", hot: false } : null,
    benchWeekendAvg != null ? { label: t("bench.weekend"), rate: t("bench.avg", { kw: kwText(benchWeekendAvg / 24) }), perDay: kwhText(benchWeekendAvg), perMonth: "—", cost: rate != null ? t("bench.perDay", { cost: money(benchWeekendAvg * rate, 2) }) : "—", hot: false } : null,
    baseKw != null ? { label: t("bench.base"), rate: kwText(baseKw), perDay: kwhText(baseDayKwh!), perMonth: kwhText(baseMonthKwh!), cost: baseMonthCost != null ? t("bench.perMonth", { cost: money(baseMonthCost) }) : "—", hot: true } : null,
  ].filter((row): row is NonNullable<typeof row> => !!row);
  const cutBillShare = cutMonthKwh != null && monthKwh > 0 ? Math.min(1, cutMonthKwh / monthKwh) : null;
  const benchmark = {
    days: reportDays, weekdayAvg: benchWeekdayAvg, weekendAvg: benchWeekendAvg, baseKw, baseDayKwh, byDesignKw, closeToWeekend, rows: benchmarkRows,
    intro: benchWeekdayAvg != null && baseKw != null
      ? paragraph([
        t(benchWeekendAvg != null ? "bench.intro" : "bench.introNoWeekend", { weekday: kwhText(benchWeekdayAvg), weekend: benchWeekendAvg != null ? kwhText(benchWeekendAvg) : "", kw: kwText(baseKw), day: kwhText(baseDayKwh!) }),
        closeToWeekend ? t("bench.same") : benchWeekendAvg != null ? t("bench.weekendsAdd", { kwh: kwhText(Math.max(0, benchWeekendAvg - baseDayKwh!)) }) : "",
      ])
      : t("bench.none"),
    caption: paragraph([
      t("cap.daily"),
      // A one-day chart has no average line to describe.
      oneDay ? "" : benchWeekdayAvg != null ? t("cap.solidValue", { kwh: kwhText(benchWeekdayAvg) }) : t("cap.solid"),
      t("cap.dashed", { value: baseKw != null ? t("cap.dashedValue", { kw: kwText(baseKw), day: kwhText(baseDayKwh!) }) : "", same: closeToWeekend && benchWeekendAvg != null ? t("cap.sameAsWeekend", { kwh: kwhText(benchWeekendAvg) }) : "" }),
      t("cap.paler"),
    ]),
    outro: cutMonthKwh == null || cutBillShare == null ? ""
      : cutKw! < 0.005 && byDesignKw > 0 ? t("outro.allByDesign", { kw: kwText(byDesignKw), day: kwhText(byDesignKw * 24) })
      : paragraph([cutBillShare >= 0.5
        ? t("outro.high", { kwh: kwhText(cutMonthKwh), pct: pctText(cutBillShare), costs: cutMonthCost != null && monthCost != null ? t("outro.costs", { base: money(cutMonthCost), month: money(monthCost) }) : "",
          extra: monthCost != null && cutMonthCost != null ? t("bench.perMonth", { cost: money(Math.max(0, monthCost - cutMonthCost)) }) : kwhText(Math.max(0, monthKwh - cutMonthKwh)) })
        : t("outro.low", { kwh: kwhText(cutMonthKwh), pct: pctText(cutBillShare) }),
        byDesignKw > 0 ? t("outro.byDesign", { kw: kwText(byDesignKw), day: kwhText(byDesignKw * 24) }) : ""]),
  };

  // ---------- 4. weekday pattern (an average day, for lights-on hours) ----------
  // Lights-on hours with groups: the average day as one line per group, over the same complete days.
  const series = meterSeries([project, ...data.current.spaces]);
  const lines = lighting && groupTree ? groupProfileLines({ tree: groupTree, series, dates: days.filter(day => day.complete).map(day => day.date), otherLabel: t("group.other") }) : [];
  const alikeNames = groupTree ? (comparableGroups(groupTree) ?? []).map(group => group.name) : [];
  const pattern = lighting
    ? lightsPattern({ project, days, openRange, published: hoursPublished ? openingLabelText(hours, locale) : null, locale,
      lines: lines.map((line, index) => ({ ...line, colour: LINE_PALETTE[index % LINE_PALETTE.length]! })), alikeNames: list(alikeNames) })
    : weekdayPattern({ project, days, openRange, baseKw, circuits: raw.map((circuit, index) => ({ name: circuits[index]!.name, plural: isPlural(circuits[index]!), category: circuit.category, cells: circuit.cells })), hoursPublished, site, locale });

  // ---------- 5. screening ----------
  const tail = circuits.filter(circuit => circuit.eveningKwh != null && circuit.eveningKwh >= 0.3);
  // Lights-on hours: lights switched on before their time in the evening.
  const early = circuits.filter(circuit => circuit.earlyKwh != null && circuit.earlyKwh >= 0.3);
  const habits = tail.length + early.length;
  const flat = circuits.filter(circuit => circuit.flat);
  // Always on by design: running day and night is their job, so they are named once, never as a saving.
  const byDesign = circuits.filter(circuit => circuit.alwaysOnByDesign);
  const target = flat.find(circuit => !isEquipment(circuit.category)) ?? flat[0];
  // Lights run every day; opening hours count five working days a week.
  const closedHoursPerMonth = lighting ? 30 * (24 - openLength(openRange)) : 30 * 24 - 30 * 5 / 7 * openLength(openRange);
  const targetSaving = target?.closedBase != null && rate != null ? target.closedBase * closedHoursPerMonth * rate : null;
  const perMonth = (kwh: number) => lighting ? kwh * 30 : kwh * 30 * 5 / 7;
  const tailSaving = rate != null && habits ? [...tail.map(circuit => circuit.eveningKwh!), ...early.map(circuit => circuit.earlyKwh!)].reduce((sum, kwh) => sum + perMonth(kwh), 0) * rate : null;
  const tailNames = list([
    ...tail.map(circuit => lt("call.tailItem", { name: inl(circuit.name), time: clock(openRange.to, locale), kwh: grouped(circuit.eveningKwh!, 1) })),
    ...early.map(circuit => t("lights.call.earlyItem", { name: inl(circuit.name), time: clock(openRange.from, locale), kwh: grouped(circuit.earlyKwh!, 1) })),
  ]);
  const flatNames = list(flat.map(circuit => inl(circuit.name)));
  const callout = paragraph([
    habits || flat.length ? lt(habits ? "call.habits" : "call.alwaysOn") : t(byDesign.length ? "call.noneElse" : "call.none"),
    habits ? lt(habits === 1 ? "call.timer.one" : "call.timer.other", { items: capitalise(tailNames), worth: tailSaving != null ? lt("call.worth", { cost: money(tailSaving) }) : "", end: t(flat.length ? "call.semicolon" : "call.period") }) : "",
    // A new sentence when nothing came before it; after "…timer;" it carries on the same sentence.
    flat.length ? lt(flat.length === 1 ? "call.flat.one" : "call.flat.other", { names: habits ? flatNames : en ? `The ${flatNames}` : capitalise(flatNames), site }) : "",
    target && targetSaving != null && target.monthCost != null ? lt(plural(target) ? "call.target.other" : "call.target.one", { name: theName(target.name), saving: money(targetSaving), cost: money(target.monthCost), year: money(targetSaving * 12) }) : "",
    byDesign.length ? t("call.byDesign", { names: list(byDesign.map(circuit => circuit.name)) }) : "",
  ]);
  const screening = {
    intro: lt("scr.intro", { days: dates.length, range: hourRange(openRange.from, openRange.to, locale), pct: pctText(SCREEN_PCT), kwh: SCREEN_KWH }),
    rows: circuits.map(circuit => {
      const per = (value: number | null) => { if (value == null) return "—"; const each = (value / circuit.meterIds.length).toFixed(2); return plural(circuit) ? t("scr.each", { value: each }) : each; };
      return { label: circuit.label, code: circuit.code, open: per(circuit.openBase), closed: per(circuit.closedBase), finding: circuit.finding };
    }),
    callout,
    note: lt("scr.note", { days: dates.length, schedule: lt(hoursPublished ? "scr.published" : "scr.assumed"), pct: pctText(SCREEN_PCT), kwh: SCREEN_KWH }),
  };

  const headlineTopic: HeadlineTopic = lighting ? daytimeNotable ? "daytime" : "night"
    : cutBillShare != null && cutBillShare >= 0.5 && cutMonthCost != null && monthCost != null ? "always-on"
    : closedShare != null && closedShare >= 0.4 ? "after-hours" : "working-hours";
  const title = noReadings ? { before: t("day.none.title"), emphasis: t("day.none.titleEmphasis") }
    : partDay ? { before: t("day.missing.title"), emphasis: t("day.missing.titleEmphasis") }
    : lighting ? lightsHeadline(closedShare, daytimeNotable, lt) : headline(site, cutShare, closedShare, t);
  const generatedDay = generatedAt.slice(0, 10);
  return {
    locale, hoursMeaning: meaning, projectName: data.projectName, siteWord, timezone: data.timezone, tzLabel, from: dates[0] ?? "", to: dates.at(-1) ?? "", dayCount: dates.length, generatedAt,
    currency, rate, rateLabel,
    masthead: { site: data.projectName, detail: [place, t(`mast.report.${siteWord}`)].filter(Boolean).join(" · "), period: periodText, periodNote: t("mast.periodNote", { days: dates.length, tz: tzLabel }) },
    title, lede, keyFigures,
    // A day with readings missing, or none at all, says only that: nothing is read into part of a day.
    headline: noReadings || partDay ? `${title.before}${title.emphasis}`
      : headlineTopic === "daytime" ? t(rate != null ? "lights.head.daytimeCost" : "lights.head.daytime", { pct: pctText(closedShare!), cost: rate != null ? money(closedKwh * rate * 30 / Math.max(dates.length, 1)) : "" })
      : headlineTopic === "night" ? nightFigures ? t(nightNone ? "lights.head.nightNone" : "lights.head.night", nightFigures) : `${title.before}${title.emphasis}`
      : headlineTopic === "always-on" ? t("head.alwaysOn", { base: money(cutMonthCost), month: money(monthCost) })
      : headlineTopic === "after-hours" ? t(rate != null ? "head.closedCost" : "head.closed", { pct: pctText(closedShare!), cost: rate != null ? money(buckets.closedKwh * rate * 30 / Math.max(dates.length, 1)) : "" })
      : t("head.working"),
    headlineTopic,
    profile: { intro: profileIntro, zones: profileZones, caption: profileCaption, hasMap },
    groups,
    reference: hasMap ? reference : null,
    zones, circuits, estimate, benchmark, pattern, screening, standout: standoutReport(project === data.current.project ? data : { ...data, current: { ...data.current, project } }, locale),
    daytime: daytime ? daytimeBlock(daytime, locale, oneDay) : null,
    averageDay,
    blocks: groupTree ? blockComparison(groupTree, averageDayKwh, { t, list }) : null,
    perLight: data.lightCounts?.length ? perLightBlock(energyPerLight({ counts: data.lightCounts, tree: groupTree, series, dates, names: new Map(raw.flatMap(circuit => circuit.meters.map(meter => [meter.id, meter.name] as const))) }), t) : null,
    noUse: noUseBlock(metersWithNoUse(raw.flatMap(circuit => circuit.meters), dates), { t, list, locale, mustRun: mustRunIds(raw.flatMap(circuit => circuit.meters), data) }),
    footer: { left: t("foot.left", { count: circuitCount, tz: tzLabel }), right: t("foot.right", { date: en ? `${shortDate(generatedDay)} ${generatedAt.slice(0, 4)}` : formatPeriod(generatedDay, generatedDay, locale) }) },
  };
}

const ordinal = (n: number) => ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"][n] ?? `#${n}`;

/**
 * The weekday opening window as whole hours, for labels and the shaded band. For lights-on hours it is the night
 * window of every day, and `to` is earlier than `from` when it runs past midnight (19 → 7).
 */
export function openingWindow(hours: Record<string, Array<{ from: string; to: string }>>, lighting = false) {
  const days = lighting ? ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] : ["monday", "tuesday", "wednesday", "thursday", "friday"];
  const ranges = days.flatMap(day => hours[day] ?? []);
  const toHour = (time: string) => { const [h = "0", m = "0"] = time.split(":"); return Number(h) + Number(m) / 60; };
  if (!ranges.length) return lighting ? { from: 19, to: 7 } : { from: 8, to: 18 };
  const overnight = ranges.filter(isOvernight);
  if (overnight.length) {
    // The earliest evening start and the latest morning end of the nights.
    return { from: Math.round(Math.min(...overnight.map(range => toHour(range.from)))) % 24, to: Math.round(Math.max(...overnight.map(range => toHour(range.to)))) };
  }
  return { from: Math.round(Math.min(...ranges.map(range => toHour(range.from)))), to: Math.round(Math.max(...ranges.map(range => toHour(range.to)))) };
}
/** Whole hours inside an opening window; 19 → 7 is 12 hours. */
export const openLength = (range: { from: number; to: number }) => range.to >= range.from ? range.to - range.from : range.to + 24 - range.from;
export const inWindow = (range: { from: number; to: number }, hour: number) => range.to >= range.from ? hour >= range.from && hour < range.to : hour >= range.from || hour < range.to;
/** The published hours of the first day that has some, as written: "19:00 → 07:00 next day". */
function openingLabelText(hours: Record<string, Array<{ from: string; to: string }>>, locale: EnergyIqLocale) {
  const range = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map(day => hours[day]?.[0]).find(Boolean);
  return range ? hoursRangeLabel(range, locale) : "";
}

/** Lights-on hours: a warning about daytime use when it is notable, else that no lights were left on in the daytime. */
function lightsHeadline(closedShare: number | null, daytimeNotable: boolean, lt: T): SiteReport["title"] {
  return daytimeNotable && closedShare != null
    ? { before: lt("lights.title.daytime", { pct: pctText(closedShare) }), emphasis: lt("lights.title.daytimeEmphasis") }
    : { before: lt("lights.title.night"), emphasis: lt("lights.title.nightEmphasis") };
}

/** "Three-quarters of the office load never switches off", or the outside-hours story, or the steady story. `site` is the reader's word for it. */
function headline(site: string, baseShare: number | null, closedShare: number | null, t: T): SiteReport["title"] {
  if (baseShare != null && baseShare >= 0.45) {
    const fractions: Array<[number, SiteReportModelKey]> = [[1 / 2, "fraction.half"], [3 / 5, "fraction.threeFifths"], [2 / 3, "fraction.twoThirds"], [3 / 4, "fraction.threeQuarters"], [4 / 5, "fraction.fourFifths"], [9 / 10, "fraction.nineTenths"]];
    const [value, key] = fractions.reduce((best, item) => Math.abs(item[0] - baseShare) < Math.abs(best[0] - baseShare) ? item : best);
    const word = t(key);
    const phrase = Math.abs(value - baseShare) <= 0.025 ? capitalise(word) : t(baseShare < value ? "title.nearly" : "title.over", { word });
    return { before: t("title.alwaysOn", { phrase, site }), emphasis: t("title.alwaysOnEmphasis") };
  }
  if (closedShare != null && closedShare >= 0.4) return { before: t("title.closed", { pct: pctText(closedShare) }), emphasis: t("title.closedEmphasis") };
  return { before: t("title.steady", { site }), emphasis: t("title.steadyEmphasis") };
}

/** The groups for the report: top-level shares for the donut and comparison, every group in reading order, and the breakdown. */
function reportGroups(tree: MeterGroupTree, monthKwh: number, t: T, averageDayKwh: number | null): ReportGroups {
  const measured = tree.kwh - tree.unmeteredKwh;
  // Colour follows the group (sorted by name), never its size, like the zones.
  const byName = [...tree.children].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const breakdown = groupBreakdown(tree, averageDayKwh);
  // The same whole percentages as the breakdown, so a sentence and the bars beside it never disagree by a point.
  const pctOf = new Map(breakdown.map(row => [row.key, row.pct]));
  const top = tree.children.map(group => ({ key: group.id, name: group.name, kwh: group.kwh, share: group.share, pct: pctOf.get(group.id) ?? Math.round(group.share * 100), monthKwh: measured > 0 ? group.kwh / measured * monthKwh : 0, colour: ZONE_PALETTE[byName.indexOf(group) % ZONE_PALETTE.length]! }));
  const parentOf = new Map<string, string>();
  const visit = (node: MeterGroupNode) => { for (const child of node.children) { parentOf.set(child.id, node.name); visit(child); } };
  visit(tree);
  // Every group in reading order, each followed by the groups inside it, in the order someone saved for them.
  const inOrder = (node: MeterGroupNode): MeterGroupNode[] => inSavedOrder(node.children).flatMap(child => [child, ...inOrder(child)]);
  const rows = inOrder(tree).map(group => ({ key: group.id, name: group.name, depth: group.depth - 1, kwh: group.kwh, share: group.share, parent: parentOf.get(group.id) ?? tree.name,
    meters: group.meters.filter(meter => !meter.unmetered).map(meter => meter.name), singleMeter: group.singleMeter }));
  const biggest = biggestMeterGroup(tree);
  const summary = [top.map(group => t("summary.share", { name: group.name, pct: `${group.pct}%` })).join(" · "), biggest ? t("summary.biggest", { name: biggest.name }) : ""].filter(Boolean).join(" — ");
  const biggestParent = biggest ? parentOf.get(biggest.id) ?? null : null;
  return {
    summary, top, rows, unmeteredKwh: tree.unmeteredKwh, breakdown,
    biggest: biggest ? { name: biggest.name, singleMeter: biggest.singleMeter, share: tree.kwh > 0 ? biggest.kwh / tree.kwh : 0, parent: biggestParent === tree.name ? null : biggestParent } : null,
  };
}

/**
 * Alike top-level groups side by side (group-insights.ts): the groups every one of them has, matched by name, in kWh on
 * an average day, so Block lighting is set against Block lighting rather than one circuit against another. Null when
 * no two top-level groups are alike, they share no group, or the site has no average day.
 */
function blockComparison(tree: MeterGroupTree, averageDayKwh: number | null, text: { t: T; list: (items: string[]) => string }): ReportBlocks | null {
  const { t, list } = text;
  const alike = comparableGroups(tree);
  if (!alike || averageDayKwh == null || tree.kwh <= 0) return null;
  const { shared } = likeForLike(alike);
  if (!shared.length) return null;
  const perDay = (kwh: number) => averageDayKwh * kwh / tree.kwh;
  const names = alike.map(group => group.name);
  const two = alike.length === 2;
  // For two: which uses more, and by how much; within LIKE_CLOSE_SHARE they are close.
  const diff = (values: number[]) => {
    if (!two) return "";
    const [a = 0, b = 0] = values, high = Math.max(a, b), low = Math.min(a, b);
    return low > 0 && high / low - 1 >= LIKE_CLOSE_SHARE ? t("blocks.more", { name: a >= b ? names[0]! : names[1]!, pct: pctText(high / low - 1) }) : low > 0 || high === 0 ? t("blocks.close") : t("blocks.only", { name: a >= b ? names[0]! : names[1]! });
  };
  const rows = shared.map(part => ({ name: part.name, perDay: part.kwh.map(perDay), diff: diff(part.kwh), total: false }));
  const totals = alike.map(group => perDay(group.kwh));
  const day = (value: number) => kwhText(value);
  let finding: string;
  const gaps = rows.map(row => {
    const high = Math.max(...row.perDay), low = Math.min(...row.perDay);
    return { row, high, low, gap: low > 0 ? high / low - 1 : 0, highName: names[row.perDay.indexOf(high)]!, lowName: names[row.perDay.indexOf(low)]! };
  }).filter(item => item.low > 0 && item.high - item.low >= 0.05).sort((a, b) => b.gap - a.gap);
  const widest = gaps[0];
  if (!widest || widest.gap < LIKE_CLOSE_SHARE) finding = t("blocks.close.all", { pct: pctText(LIKE_CLOSE_SHARE) });
  else finding = t(two ? "blocks.widest" : "blocks.widestMany", { part: widest.row.name, high: widest.highName, low: widest.lowName, pct: pctText(widest.gap), highKwh: day(widest.high), lowKwh: day(widest.low) });
  return {
    heading: two ? t("blocks.headingTwo", { a: names[0]!, b: names[1]! }) : t("blocks.headingMany", { names: list(names) }),
    intro: t("blocks.intro", { finding }),
    caption: t("blocks.caption"),
    groups: alike.map(group => ({ key: group.id, name: group.name })),
    rows: [...rows, { name: t("blocks.total"), perDay: totals, diff: diff(alike.map(group => group.kwh)), total: true }],
  };
}

/** Energy per light for the report: each meter with a count, grouped by the group it is filed in, with a group row after two or more. */
function perLightBlock(found: ReturnType<typeof energyPerLight>, t: T): ReportPerLight {
  const rows: ReportPerLight["rows"] = [];
  const groupRow = (key: string | null) => {
    const group = key ? found.groups.find(item => item.key === key) : undefined;
    if (group && group.meters >= 2) rows.push({ kind: "group", name: t("perLight.groupRow", { name: group.name }), group: group.name, lights: group.lights, perDay: group.perDay, perLight: group.perLight });
  };
  found.meters.forEach((meter, index) => {
    rows.push({ kind: "meter", name: meter.name, group: meter.group, lights: meter.lights, perDay: meter.perDay, perLight: meter.perLight });
    if (found.meters[index + 1]?.groupKey !== meter.groupKey) groupRow(meter.groupKey);
  });
  return { heading: t("perLight.heading"), intro: t("perLight.intro"), note: found.groups.some(group => group.meters >= 2) ? t("perLight.note") : t("perLight.noteMeters"), rows };
}

/**
 * Meters that used nothing in the dates, said plainly: "Pavilion fan: no use from 4–10 Nov". That is never a fault for
 * something that can rightly sit unused; a meter that should run (`mustRun`: always on by design, or lighting at a
 * lights-on site) is named as something to check on site instead, as Data availability and the alerts treat it.
 */
function noUseBlock(found: ReturnType<typeof metersWithNoUse>, text: { t: T; list: (items: string[]) => string; locale: EnergyIqLocale; mustRun: ReadonlySet<string> }): ReportNoUse | null {
  const { t, list, locale, mustRun } = text;
  if (!found.length) return null;
  const check = found.filter(({ meter }) => mustRun.has(meter.id)).map(({ meter }) => meter.name);
  return {
    heading: t("noUse.heading"),
    items: found.map(({ meter, dates }) => { const runs = dateRuns(dates, locale); return t(runs.length === 1 && dates.length > 1 ? "noUse.item" : "noUse.itemOn", { name: meter.name, dates: list(runs) }); }),
    note: !check.length ? t("noUse.note") : sentences([
      t(check.length === 1 ? "noUse.check.one" : "noUse.check.other", { names: list(check) }),
      check.length < found.length ? t("noUse.noteOthers") : "",
    ], locale),
  };
}

/**
 * "About the site and its meters" by group: each top-level group with its total and share, what it splits into, the
 * meters that measure it, and the panels it is wired from as a detail. The biggest part of a group that one meter
 * measures on its own is named, because nothing below it can say more.
 */
function groupProfile(tree: MeterGroupTree, text: { t: T; list: (items: string[]) => string; paragraph: (parts: string[]) => string; inl: (name: string) => string; pct: ReadonlyMap<string, number> }): Array<{ heading: string; text: string }> {
  const { t, list, paragraph, inl } = text;
  const part = (item: { name: string; kwh: number; share: number }) => t("group.part", { name: item.name, kwh: kwhText(item.kwh), pct: pctText(item.share) });
  const panelsIn = (node: MeterGroupNode): string[] => [...new Set([...node.meters.flatMap(meter => meter.panel ? [meter.panel] : []), ...node.children.flatMap(panelsIn)])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  // Groups in the order someone saved for them, as on the Overview; `lead` is still the biggest group inside one.
  const entries = inSavedOrder(tree.children).map(group => {
    const meters = group.meters.filter(meter => !meter.unmetered);
    const lead = group.children[0];
    const panels = panelsIn(group);
    return {
      heading: t("group.heading", { name: group.name, kwh: kwhText(group.kwh), pct: text.pct.has(group.id) ? `${text.pct.get(group.id)}%` : pctText(group.share) }),
      text: paragraph([
        group.children.length ? t("group.split", { parts: list(inSavedOrder(group.children).map(part)) }) : "",
        !group.children.length && group.singleMeter && meters[0] ? t("group.oneMeter", { name: meters[0].name }) : meters.length ? t("group.meters", { meters: list(meters.map(part)) }) : "",
        lead && lead.singleMeter && group.children.length > 1 ? t("group.biggestSingle", { name: lead.name, parent: inl(group.name) }) : "",
        panels.length ? t(panels.length === 1 ? "group.panels.one" : "group.panels.other", { panels: list(panels) }) : "",
      ]),
    };
  });
  const unmetered = tree.meters.find(meter => meter.unmetered);
  const loose = tree.meters.filter(meter => !meter.unmetered);
  return [
    ...entries,
    ...loose.map(meter => ({ heading: t("group.heading", { name: meter.name, kwh: kwhText(meter.kwh), pct: pctText(meter.share) }), text: t("group.oneMeter", { name: meter.name }) })),
    ...(unmetered ? [{ heading: unmetered.name, text: t("group.unmeteredLine", { kwh: kwhText(unmetered.kwh), pct: pctText(unmetered.share) }) }] : []),
  ];
}

/** Without a floor layout, each space is a zone. */
function spacesAsZones(items: Array<{ space: string; circuit: ReportCircuit }>): ReportZone[] {
  const spaces = [...new Set(items.map(item => item.space))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return spaces.map((space, index) => {
    const own = items.filter(item => item.space === space).map(item => item.circuit);
    return { key: space, label: space, area: null, board: [...new Set(own.map(circuit => circuit.board))].join(" + "), rect: null, subgroup: false, parentRoom: null, equipment: null, direction: null, rooms: [],
      circuitKeys: own.map(circuit => circuit.key), monthKwh: own.reduce((sum, circuit) => sum + circuit.monthKwh, 0), periodKwh: own.reduce((sum, circuit) => sum + circuit.periodKwh, 0), share: 0, alwaysOn: own.every(circuit => circuit.flat), colour: ZONE_PALETTE[index % ZONE_PALETTE.length]! };
  });
}

// ---------- 4. weekday hour-by-hour ----------
function weekdayPattern(input: { project: ScopeData; days: AnalysisDay[]; openRange: { from: number; to: number }; baseKw: number | null; circuits: Array<{ name: string; plural: boolean; category: AnalysisCategory | "overall"; cells: Cells }>; hoursPublished: boolean; site: string; locale: EnergyIqLocale }): SiteReport["pattern"] {
  const { locale } = input, t = modelText(locale), en = locale === "en";
  const inl = (name: string) => en ? inline(name) : name;
  const weekdays = input.days.filter(day => day.complete && day.dayType === "weekday").map(day => day.date);
  if (weekdays.length < 3 || !input.project.total) return null;
  const cells = completeCells(input.project.total, new Set(weekdays));
  const hourMean = (source: Cells, hour: number) => mean(weekdays.map(date => source.get(cellKey(date, hour))).filter((value): value is number => value !== undefined)) ?? 0;
  const profile = Array.from({ length: 24 }, (_, hour) => hourMean(cells, hour));
  const base = input.baseKw ?? Math.min(...profile);
  const peakHour = profile.reduce((best, value, hour) => hour >= 6 && hour < 22 && value > profile[best]! ? hour : best, 6);
  const peakKw = profile[peakHour]!;
  const range = Math.max(peakKw - base, 0.001);
  const rel = (hour: number) => (profile[hour]! - base) / range;
  // Implied working day: clearly above base in the morning, still well above it in the evening.
  const start = profile.findIndex((_, hour) => hour >= 4 && rel(hour) >= 0.15);
  let end = -1;
  for (let hour = 23; hour >= 0; hour -= 1) if (rel(hour) >= 0.6) { end = hour + 1; break; }
  if (start < 0 || end <= start) return null;
  // Arrival ramp: the largest morning rise, annotated where it starts, followed up to where it levels off.
  let ramp = start;
  for (let hour = start; hour < Math.min(12, end); hour += 1) if (profile[hour + 1]! - profile[hour]! > profile[ramp + 1]! - profile[ramp]!) ramp = hour;
  let rampTop = ramp + 1;
  while (rampTop < 12 && profile[rampTop + 1]! > profile[rampTop]! && rel(rampTop) < 0.85) rampTop += 1;
  // Lunch dip: the lowest point between 11:00 and 15:00, clearly below the hour before and the afternoon after.
  const low = [11, 12, 13, 14].reduce((best, hour) => profile[hour]! < profile[best]! ? hour : best, 11);
  const pre = [9, 10, 11, 12].filter(hour => hour < low).reduce((best, hour) => profile[hour]! > profile[best]! ? hour : best, Math.max(9, low - 1));
  const depth = profile[pre]! - profile[low]!;
  const afternoon = Math.max(...profile.slice(low + 1, Math.max(low + 2, Math.min(end + 1, 19))));
  const dipHours = low > pre && depth >= 0.05 * range && afternoon > profile[low]! + 0.05 * range
    ? [low - 1, low, low + 1].filter(hour => hour > pre && profile[hour]! <= profile[pre]! - depth * 0.6) : [];
  const peakHours = profile.map((value, hour) => ({ value, hour })).filter(item => item.hour >= 6 && item.hour < 22 && item.value >= 0.97 * peakKw).map(item => item.hour);
  const peakFrom = Math.min(...peakHours), peakTo = Math.max(...peakHours) + 1;
  const peakLow = Math.min(...peakHours.map(hour => profile[hour]!));
  let linger = end - 1;
  for (let hour = end; hour < 24; hour += 1) if (rel(hour) >= 0.1) linger = hour;
  const lights = input.circuits.filter(circuit => circuit.category === "light");
  const lightAbove = (hour: number) => lights.reduce((sum, circuit) => sum + hourMean(circuit.cells, hour) - hourMean(circuit.cells, 3), 0);
  const lightsLinger = linger >= end && lightAbove(linger) >= 0.5 * (profile[linger]! - base);
  const f1 = (value: number) => value.toFixed(1);
  const dipText = dipHours.length ? hourRange(Math.min(...dipHours), Math.max(...dipHours) + 1, locale) : "";
  const notes: ProfileNote[] = [
    { hour: ramp, kw: profile[ramp]!, text: t("note.ramp"), place: "left" },
    ...(dipHours.length ? [{ hour: low, kw: profile[low]!, text: t("note.dip"), place: "below" as const }] : []),
    { hour: peakHour, kw: peakKw, text: t("note.peak", { kw: kwText(peakKw), range: hourRange(peakFrom, peakTo, locale) }), place: "above-left" },
    ...(linger >= end ? [{ hour: linger, kw: profile[linger]!, text: t(lightsLinger ? "note.lightsLinger" : "note.loadLingers", { time: clock(linger + 1, locale) }), place: "above-right" as const }] : []),
  ];
  const intro = sentences([
    t(input.hoursPublished ? "pat.impliedPublished" : "pat.implied", { range: hourRange(start, end, locale), published: hourRange(input.openRange.from, input.openRange.to, locale) }),
    t(dipHours.length ? "pat.curveDip" : "pat.curve", {
      base: kwText(base), start: clock(start, locale), ramp: hourBetween(ramp, rampTop, locale), from: f1(profile[ramp]!), to: f1(profile[rampTop]!),
      dipKw: dipHours.length ? f1(mean(dipHours.map(hour => profile[hour]!))!) : "", dipRange: dipText,
      peak: f1(peakLow) === f1(peakKw) ? `${f1(peakKw)} kW` : `${f1(peakLow)}–${f1(peakKw)} kW`, peakBetween: hourBetween(peakFrom, peakTo, locale),
    }),
    linger >= end ? t(lightsLinger ? "pat.windLights" : "pat.windLoad", { end: clock(end, locale), until: clock(linger + 1, locale) }) : t("pat.fallsBack", { end: clock(end, locale) }),
  ], locale);

  // What causes the lunch dip: which circuits fall between the hour before it and the dip itself.
  let cause: string | null = null;
  if (dipHours.length) {
    const moves = input.circuits.map(circuit => {
      const before = hourMean(circuit.cells, pre), during = mean(dipHours.map(hour => hourMean(circuit.cells, hour)))!;
      return { ...circuit, before, during, drop: before - during };
    });
    const total = profile[pre]! - mean(dipHours.map(hour => profile[hour]!))!;
    const falling = moves.filter(move => move.category === "light" && move.drop > 0.02).sort((a, b) => b.drop - a.drop);
    const power = moves.filter(move => move.category !== "light");
    const lightShare = total > 0 ? falling.reduce((sum, move) => sum + move.drop, 0) / total : 0;
    if (falling.length && lightShare >= 0.5) cause = sentences([
      power.length && power.every(move => move.drop <= Math.max(0.03, move.before * 0.05)) ? t("cause.steady", { names: listText(power.map(move => inl(move.name)), locale), range: dipText }) : "",
      t(lightShare >= 0.9 ? "cause.entirely" : "cause.mostly", { items: listText(falling.map((move, index) => t(`cause.${index === 0 ? "first" : "next"}.${move.plural ? "other" : "one"}`, {
        name: inl(move.name), pct: pctText(move.drop / Math.max(move.before, 0.001)), before: move.before.toFixed(2), during: move.during.toFixed(2),
      })), locale) }),
      t("cause.together", { pct: pctText(Math.min(1, lightShare)), kw: total.toFixed(2) }),
    ], locale);
  }
  const weekdayTotal = profile.reduce((sum, value) => sum + value, 0);
  const openKwh = profile.reduce((sum, value, hour) => inWindow(input.openRange, hour) ? sum + value : sum, 0);
  const openShare = openKwh / Math.max(weekdayTotal, 0.001);
  return {
    hours: profile, openFrom: input.openRange.from, openTo: input.openRange.to, notes, intro, cause, weekdayCount: weekdays.length,
    caption: t("pat.caption", { count: weekdays.length, range: hourRange(input.openRange.from, input.openRange.to, locale), openKwh: kwhText(openKwh), pct: pctText(openShare), total: kwhText(weekdayTotal), rest: pctText(1 - openShare), site: input.site }),
  };
}

/**
 * Lights-on hours: an average day hour by hour (lights run every day), when the lights seem to come on and go off, and
 * how much of the day's use falls inside the lights-on hours. `weekdayCount` holds the number of days averaged.
 */
function lightsPattern(input: { project: ScopeData; days: AnalysisDay[]; openRange: { from: number; to: number }; published: string | null; locale: EnergyIqLocale; lines: Array<ProfileLine & { colour: string }>; alikeNames: string }): SiteReport["pattern"] {
  // A daily report draws its one day, when that day is complete; a longer report averages three days or more.
  const oneDay = input.days.length === 1;
  const { locale, openRange } = input, t = modelText(locale, oneDay);
  const complete = input.days.filter(day => day.complete).map(day => day.date);
  if (complete.length < (oneDay ? 1 : 3) || !input.project.total) return null;
  const cells = completeCells(input.project.total, new Set(complete));
  const profile = Array.from({ length: 24 }, (_, hour) => mean(complete.map(date => cells.get(cellKey(date, hour))).filter((value): value is number => value !== undefined)) ?? 0);
  const low = Math.min(...profile), high = Math.max(...profile);
  const on = (hour: number) => high - low > 0.001 && profile[hour]! - low >= 0.5 * (high - low);
  // Lights come on in the afternoon or evening and go off by the next midday: look from noon round the clock.
  const order = Array.from({ length: 24 }, (_, index) => (12 + index) % 24);
  const onAt = order.find(hour => on(hour));
  const offAt = onAt === undefined ? undefined : order.slice(order.indexOf(onAt)).find(hour => !on(hour));
  const nightKw = mean(profile.filter((_, hour) => inWindow(openRange, hour))) ?? 0;
  const dayKw = mean(profile.filter((_, hour) => !inWindow(openRange, hour))) ?? 0;
  const total = profile.reduce((sum, value) => sum + value, 0);
  const openKwh = profile.reduce((sum, value, hour) => inWindow(openRange, hour) ? sum + value : sum, 0);
  const share = openKwh / Math.max(total, 0.001);
  const range = hourRange(openRange.from, openRange.to, locale);
  return {
    hours: profile, openFrom: openRange.from, openTo: openRange.to, notes: [], cause: null, weekdayCount: complete.length,
    ...(input.lines.length ? { lines: input.lines } : {}),
    intro: sentences([
      onAt !== undefined && offAt !== undefined ? t(input.published ? "lights.pat.timingPublished" : "lights.pat.timing", { on: clock(onAt, locale), off: clock(offAt, locale), published: input.published ?? "" }) : "",
      t("lights.pat.level", { night: kwText(nightKw), day: kwText(dayKw) }),
    ], locale),
    caption: sentences([
      t("lights.pat.caption", { count: complete.length, range, openKwh: kwhText(openKwh), pct: pctText(share), total: kwhText(total), rest: pctText(1 - share) }),
      input.lines.length ? t(input.alikeNames ? "lights.pat.linesAlike" : "lights.pat.lines", { names: input.alikeNames }) : "",
    ], locale),
  };
}

/** Which lights were on in the daytime, and when, in the reader's language (see SiteReport.daytime). */
function daytimeBlock(daytime: DaytimeUse, locale: EnergyIqLocale, oneDay = false): ReportDaytime {
  // A daily report has one day: "on 7–9 am" rather than "on 7–9 am on 1 day".
  const t = modelText(locale, oneDay);
  const shown = daytime.meters.slice(0, daytime.meters.length === DAYTIME_LISTED + 1 ? DAYTIME_LISTED + 1 : DAYTIME_LISTED);
  const rest = daytime.meters.length - shown.length;
  const names = daytime.alwaysOn.map(meter => meter.name);
  const hoursOf = (meter: DaytimeUse["meters"][number]) => listText(meter.hours.map(run => hourRange(run.from, run.to, locale)), locale);
  // What the listed lights leave of the daytime use: the lights not listed and the small amounts no light is named for.
  const otherKwh = Math.max(0, daytime.kwh - shown.reduce((sum, meter) => sum + meter.kwh, 0));
  const bars: ReportDaytimeBar[] = [
    ...shown.map(meter => ({ name: meter.name, when: t(meter.days === 1 ? "daytime.when.one" : "daytime.when.other", { hours: hoursOf(meter), days: meter.days }), value: kwhText(meter.kwh), kwh: meter.kwh, other: false })),
    ...(otherKwh >= DAYTIME_NAMED_MIN_KWH ? [{ name: t("daytime.other"), when: rest > 0 ? t(rest === 1 ? "daytime.otherMore.one" : "daytime.otherMore.other", { count: rest }) : t("daytime.otherSmall"), value: kwhText(otherKwh), kwh: otherKwh, other: true }] : []),
  ];
  return {
    heading: t("daytime.heading"),
    // The same share the headline names ("only 1% …"); one that rounds to 0% is "that small amount".
    cameFrom: daytime.share != null && daytime.share >= 0.005 ? t("daytime.cameFrom", { pct: pctText(daytime.share) }) : t("daytime.cameFromSmall"),
    items: shown.map(meter => t(meter.days === 1 ? "daytime.item.one" : "daytime.item.other", {
      name: meter.name, hours: hoursOf(meter), days: meter.days, kwh: kwhText(meter.kwh),
    })),
    more: rest > 0 ? t("daytime.more", { count: rest }) : null,
    none: daytime.meters.length ? null : t("daytime.none"),
    alwaysOn: names.length ? t("daytime.alwaysOn", { names: listText(names, locale) }) : null,
    rule: t("daytime.rule", { minutes: ON_TIME_MARGIN_MINUTES }),
    bars,
  };
}

// ---------- 5. circuit screening ----------
type ScreenInput = { name: string; category: AnalysisCategory | "overall"; cells: Cells; perMeter: Cells[]; openBase: number | null; closedBase: number | null; meters: ScopeMeter[]; byDesign: boolean; periodKwh?: number | undefined };
/**
 * `allowance` (lights-on hours only) gives the share of a usual lights-on hour a light may rightly use in a clock hour:
 * the 20-minute allowance of daytime-use.ts. The hour just before the lights-on time and the first hour after the
 * lights-off time are on time when their use is within it, so a light that comes on or goes off within 20 minutes of
 * the set hours is never called early or late.
 */
function screenCircuit(circuit: ScreenInput, context: { dates: string[]; weekdayDates: string[]; isOpen: (date: string, hour: number) => boolean; openRange: { from: number; to: number }; locale: EnergyIqLocale; meaning: HoursMeaning; allowance: ((date: string, hour: number) => number) | null }) {
  const { openBase, closedBase } = circuit;
  const oneDay = context.dates.length === 1;
  const { locale } = context, t = modelText(locale, oneDay), lt = hoursText(locale, context.meaning, oneDay), at = (hour: number) => clock(hour, locale);
  // No complete hour to compare: say so, rather than calling a silent meter "steady".
  if (!circuit.cells.size) return { finding: t("find.noReadings"), eveningKwh: null, earlyKwh: null, flat: false };
  // Used nothing at all in these dates: said plainly, not as a fault.
  if (circuit.periodKwh != null && circuit.periodKwh < NO_USE_KWH) return { finding: t("find.noUse"), eveningKwh: null, earlyKwh: null, flat: false };
  // Meant to run day and night: nothing about it is a finding.
  if (circuit.byDesign) return { finding: t("find.byDesign"), eveningKwh: null, earlyKwh: null, flat: false };
  const allowed = (date: string, hour: number, value: number) => !!context.allowance && onTime(value, openBase, context.allowance(date, hour));
  // Lights-on hours: "open" is the lights-on hours and "closed" the daytime; the morning tail is lights left on too late.
  const lighting = context.meaning === "lights_on";
  const flagged = (value: number, base: number) => value > base * (1 + SCREEN_PCT) && value - base >= SCREEN_KWH;
  const openCells: Array<{ date: string; hour: number; value: number }> = [];
  let flags = 0, maxOver = 0;
  for (const [key, value] of circuit.cells) {
    const [date = "", hourText = "0"] = key.split("|"), hour = Number(hourText), open = context.isOpen(date, hour);
    if (open) openCells.push({ date, hour, value });
    const base = open ? openBase : closedBase;
    // An hour next to the lights-on hours that is within the 20-minute allowance is on time, not a mark.
    if (base != null && flagged(value, base) && (open || !allowed(date, hour, value))) { flags += 1; maxOver = Math.max(maxOver, value - base); }
  }
  const ratio = openBase && closedBase != null ? closedBase / openBase : null;
  const flat = ratio != null && ratio >= 0.85 && (closedBase ?? 0) >= 0.05;
  const neverOff = circuit.perMeter.every(cells => { const own = [...cells.values()], mid = median(own) ?? 0; return own.length > 0 && mid > 0.02 && Math.min(...own) >= mid * 0.6; });
  const quiet = flags <= Math.max(1, circuit.cells.size * 0.005);
  const several = circuit.meters.length > 1;
  const found: string[] = [];
  let eveningKwh: number | null = null, earlyKwh: number | null = null;

  if (flat && neverOff && quiet && !isEquipment(circuit.category)) {
    found.push(t(several ? "find.zero.other" : "find.zero.one", { hours: grouped(circuit.cells.size), count: numberWord(circuit.meters.length, locale), days: context.dates.length }));
  } else if (flat) {
    found.push(lt(quiet ? "find.flatQuiet" : "find.flat", { pct: pctText(ratio!) }));
  } else {
    // Evening tail: still on in the first hour after closing — on how many weekdays, and until when.
    const close = context.openRange.to;
    const tails: Array<{ first: number; offAt: number; extra: number }> = [];
    let seen = 0;
    if (closedBase != null) for (const date of context.weekdayDates) {
      const first = circuit.cells.get(cellKey(date, close));
      if (first === undefined) continue;
      seen += 1;
      if (!flagged(first, closedBase) || allowed(date, close, first)) continue;
      let hour = close, extra = 0;
      for (let value = circuit.cells.get(cellKey(date, hour)); hour < 24 && value !== undefined && flagged(value, closedBase); hour += 1, value = circuit.cells.get(cellKey(date, hour))) extra += value - closedBase;
      tails.push({ first, offAt: hour, extra });
    }
    if (tails.length >= Math.max(2, seen * 0.3)) {
      const usual = Math.round(median(tails.map(item => item.offAt))!);
      const late = lighting ? [] : tails.map(item => item.offAt).filter(offAt => offAt >= Math.max(21, usual + 1));
      eveningKwh = mean(tails.map(item => item.extra));
      const lateText = !late.length ? "" : Math.min(...late) === Math.max(...late) ? t(late.length === 1 ? "find.late.one" : "find.late.other", { count: numberWord(late.length, locale), time: at(late[0]!) })
        : t("find.lateRange", { count: numberWord(late.length, locale), from: at(Math.min(...late)), to: at(Math.max(...late)) });
      found.push(lt(`find.${circuit.category === "light" ? "lit" : "on"}${tails.length === seen ? "All" : "Some"}`, { close: at(close), count: tails.length, seen, kwh: mean(tails.map(item => item.first))!.toFixed(1), usual: at(usual), late: lateText }));
    }
    // Lights-on hours: switched on before the lights-on time, counted back from the hour before it.
    const lightsOn = context.openRange.from;
    if (lighting && closedBase != null && lightsOn > 0) {
      const earlies: Array<{ onAt: number; extra: number }> = [];
      let evenings = 0;
      for (const date of context.weekdayDates) {
        const before = circuit.cells.get(cellKey(date, lightsOn - 1));
        if (before === undefined) continue;
        evenings += 1;
        if (allowed(date, lightsOn - 1, before)) continue;
        let hour = lightsOn - 1, extra = 0;
        for (let value = circuit.cells.get(cellKey(date, hour)); hour >= 0 && value !== undefined && flagged(value, closedBase); hour -= 1, value = circuit.cells.get(cellKey(date, hour))) extra += value - closedBase;
        if (hour < lightsOn - 1) earlies.push({ onAt: hour + 1, extra });
      }
      if (earlies.length >= Math.max(2, evenings * 0.3)) {
        earlyKwh = mean(earlies.map(item => item.extra));
        found.push(t(earlies.length === evenings ? "lights.find.earlyAll" : "lights.find.earlySome", { open: at(lightsOn), count: earlies.length, seen: evenings, usual: at(Math.round(median(earlies.map(item => item.onAt))!)) }));
      }
    }
    if (openBase != null) {
      // Days when daytime use ran well above its own daytime average.
      const high = context.weekdayDates.flatMap(date => {
        const own = openCells.filter(cell => cell.date === date).map(cell => cell.value);
        const value = mean(own);
        return value != null && own.length >= 4 && flagged(value, openBase) ? [{ date, pct: value / openBase - 1 }] : [];
      });
      // Short bursts inside working hours, typical of demo or meeting-room lighting, else whole days above normal.
      const spread = Math.sqrt(mean(openCells.map(cell => (cell.value - openBase) ** 2)) ?? 0) / openBase;
      const top = openCells.reduce<(typeof openCells)[number] | null>((best, cell) => !best || cell.value > best.value ? cell : best, null);
      const busiest = [...high].sort((a, b) => b.pct - a.pct).slice(0, 3).map(item => item.date);
      // Bursts mean demos and meetings in a building; lights-on hours only look for whole nights above normal.
      if (!lighting && spread >= 0.35 && top && top.value >= openBase * 2.5 && flagged(top.value, openBase)) found.push(t("find.bursty", {
        date: shortDate(top.date, locale), time: at(top.hour), kwh: top.value.toFixed(1), times: (top.value / openBase).toFixed(1),
        busiest: busiest.length ? t("find.busiest", { days: listText(dateRuns(busiest, locale), locale) }) : "",
      }));
      else if (high.length && high.length <= 6) found.push(lt("find.high", { dates: listText(dateRuns(high.map(item => item.date), locale), locale), pct: pctText(Math.max(...high.map(item => item.pct))) }));
    }
    if (!found.length) found.push(flags === 0 ? lt(ratio != null && ratio >= 0.6 ? "find.steadyRatio" : "find.steady", { pct: ratio != null ? pctText(ratio) : "" })
      : t(flags === 1 ? "find.minor.one" : "find.minor.other", { count: flags, kwh: maxOver.toFixed(2) }));
  }
  return { finding: sentences(found, locale), eveningKwh, earlyKwh, flat };
}
