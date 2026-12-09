"use client";
import { useState } from "react";
import { configApi, type EnergyOperatingDayDto, type EnergyProjectRegionDto, type EnergyTariffFixedChargeDto, type EnergyTariffPlanDto, type EnergyTariffScheduleEntryInputDto, type EnergyTariffScheduleRevisionDto } from "../../../lib/config-api";
import type { EnergySelectOption } from "./energy-select";
import { localDay, ratePeriod } from "./electricity-rate-view";
import { useEnergyIqLocale, useMessages } from "./energyiq-locale";
import { intlLocale, translatorFor, type EnergyIqLocale, type Translate } from "./energyiq-messages";
import { dateRange } from "./operating-hours-view";
import { electricityRateMessages } from "./operating-policy-messages";
import { withCurrency } from "./money";
import { newSiteMessages } from "./new-site-messages";
import { COUNTRY_DEFAULTS, type TariffPreset } from "./site-region";
import styles from "./project-configuration-view.module.css";

/** One rate period as a person reads it off the bill: local calendar days, end day included. */
export type RateDraft = {
  key: string;
  owner: string; // "project" or a location id
  from: string;
  to: string;
  currency: string;
  rate: string;
  basis: "" | "tax_exclusive" | "tax_inclusive";
  taxName: string;
  taxPct: string;
  /** Time-of-use: `rate` is then the off-peak price. */
  peak?: { rate: string; days: EnergyOperatingDayDto[]; from: string; to: string; holidaysOffPeak: boolean };
  /** Carried through edits untouched, so saving a period never drops them. */
  fixedCharges?: EnergyTariffFixedChargeDto[];
  plan?: EnergyTariffPlanDto;
};

const WEEK: EnergyOperatingDayDto[] = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/** The currency and tax a brand-new rate starts with: the site's own country, or Singapore's for older projects. */
export function rateDefaults(region?: EnergyProjectRegionDto): Pick<RateDraft, "currency" | "basis" | "taxName" | "taxPct"> {
  return region?.country === "MY"
    ? { currency: "MYR", basis: "", taxName: "SST", taxPct: "8" }
    : { currency: "SGD", basis: "tax_exclusive", taxName: "GST", taxPct: "9" };
}

const DAY_MS = 86_400_000;
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Midnight at the start of `date` in the project's time zone, written with its UTC offset (e.g. 2026-10-01T00:00:00+08:00). */
export function zonedMidnight(date: string, timeZone: string): string {
  const wallClock = (instant: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(instant)).map(part => [part.type, part.value]));
    return Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
  };
  const guess = Date.parse(`${date}T00:00:00Z`);
  let offset = wallClock(guess) - guess;
  offset = wallClock(guess - offset) - (guess - offset);
  const minutes = Math.round(offset / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const pad = (value: number) => String(Math.floor(Math.abs(value))).padStart(2, "0");
  return `${date}T00:00:00${sign}${pad(minutes / 60)}:${pad(Math.abs(minutes) % 60)}`;
}

export function rateDraftsFromRevision(revision: EnergyTariffScheduleRevisionDto | undefined, timeZone: string, region?: EnergyProjectRegionDto): RateDraft[] {
  if (!revision?.entries.length) return [{ key: "rate-new-1", owner: "project", from: "", to: "", rate: "", ...rateDefaults(region) }];
  return [...revision.entries].sort((a, b) => a.effective_from.localeCompare(b.effective_from)).map(entry => {
    const period = ratePeriod(entry, timeZone);
    return {
      key: entry.id,
      owner: entry.owner.kind === "project" ? "project" : entry.owner.scope_id,
      from: period.from,
      to: period.to ?? "",
      currency: entry.currency,
      rate: String(entry.rate_per_kwh),
      basis: entry.rate_basis ?? "",
      taxName: entry.tax?.name ?? "GST",
      taxPct: entry.tax ? String(entry.tax.rate_pct) : "9",
      ...(entry.time_of_use ? {
        peak: {
          rate: String(entry.time_of_use.peak_rate_per_kwh),
          days: entry.time_of_use.peak_windows[0]?.days ?? [],
          from: entry.time_of_use.peak_windows[0]?.from ?? "14:00",
          to: entry.time_of_use.peak_windows[0]?.to ?? "22:00",
          holidaysOffPeak: entry.time_of_use.holidays_off_peak,
        },
      } : {}),
      ...(entry.fixed_charges?.length ? { fixedCharges: entry.fixed_charges } : {}),
      ...(entry.plan ? { plan: entry.plan } : {}),
    };
  });
}

/** A new period that starts the day after the latest one ends, keeping its currency, tax and location. */
export function nextRateDraft(drafts: RateDraft[], key: string): RateDraft {
  const last = [...drafts].sort((a, b) => (a.to || a.from).localeCompare(b.to || b.from)).at(-1);
  return {
    key, owner: last?.owner ?? "project", from: last?.to ? addDays(last.to, 1) : "", to: "", currency: last?.currency ?? "SGD", rate: "",
    basis: last?.basis ?? "tax_exclusive", taxName: last?.taxName ?? "GST", taxPct: last?.taxPct ?? "9",
    // A new period keeps the same peak hours and fixed charges; its prices are typed afresh.
    ...(last?.peak ? { peak: { ...last.peak, rate: "" } } : {}),
    ...(last?.fixedCharges ? { fixedCharges: last.fixedCharges } : {}),
  };
}

/** The published tariffs offered for the site's country; sites with no country count as Singapore. */
export const tariffPresetsFor = (region?: EnergyProjectRegionDto): TariffPreset[] => COUNTRY_DEFAULTS[region?.country ?? "SG"].tariffs;

/**
 * Fills a period's prices, tax and charges from a published tariff, keeping its dates and location.
 * The plan is named in English, as the New project form saves it, so reports read the same in every language.
 */
export function draftWithPlan(draft: RateDraft, preset: TariffPreset): RateDraft {
  const { peak: _peak, fixedCharges: _fixedCharges, plan: _plan, ...kept } = draft;
  return {
    ...kept,
    ...rateDefaults({ country: preset.country }),
    rate: String(preset.rate),
    ...(preset.peak ? { peak: { rate: String(preset.peak.rate), days: [...preset.peak.days], from: preset.peak.from, to: preset.peak.to, holidaysOffPeak: true } } : {}),
    ...(preset.fixedCharges.length ? { fixedCharges: preset.fixedCharges } : {}),
    plan: { id: preset.id, label: translatorFor(newSiteMessages, "en")(`plan.${preset.id}`), source: preset.source },
  };
}

/** The person's own price: the prices stay as typed, and the published plan and its charges are dropped. */
export function draftWithOwnPrice(draft: RateDraft): RateDraft {
  const { fixedCharges: _fixedCharges, plan: _plan, ...kept } = draft;
  return kept;
}

/** Checks the periods in plain words and converts them to what the server stores (instants, end exclusive). */
export function rateEntriesForSave(drafts: RateDraft[], timeZone: string, locale: EnergyIqLocale = "en"): EnergyTariffScheduleEntryInputDto[] {
  const t = translatorFor(electricityRateMessages, locale);
  if (!drafts.length) throw new Error(t("error.none"));
  drafts.forEach((draft, index) => {
    const number = index + 1;
    if (!draft.from) throw new Error(t("error.start", { number }));
    if (draft.to && draft.to < draft.from) throw new Error(t("error.order", { number }));
    const rate = Number(draft.rate);
    if (!draft.rate.trim() || !Number.isFinite(rate) || rate <= 0) throw new Error(t("error.price", { number }));
    const tax = Number(draft.taxPct);
    if (draft.basis && (!draft.taxPct.trim() || !Number.isFinite(tax) || tax < 0 || tax > 100)) throw new Error(t("error.tax", { number, tax: draft.taxName || t("error.taxFallback") }));
    if (draft.peak) {
      const peak = Number(draft.peak.rate);
      if (!draft.peak.rate.trim() || !Number.isFinite(peak) || peak <= 0 || !draft.peak.days.length || draft.peak.to <= draft.peak.from) throw new Error(t("error.peak", { number }));
    }
  });
  const numbered = drafts.map((draft, index) => ({ draft, number: index + 1 }));
  for (const owner of new Set(drafts.map(draft => draft.owner))) {
    const sameArea = numbered.filter(item => item.draft.owner === owner).sort((a, b) => a.draft.from.localeCompare(b.draft.from));
    for (let index = 1; index < sameArea.length; index += 1) {
      const before = sameArea[index - 1]!, after = sameArea[index]!;
      if (!before.draft.to) throw new Error(t("error.openEnded", { before: before.number, after: after.number, date: dateRange(addDays(after.draft.from, -1), addDays(after.draft.from, -1), locale) }));
      if (before.draft.to >= after.draft.from) throw new Error(t("error.overlap", { before: before.number, after: after.number }));
    }
  }
  return drafts.map(draft => ({
    owner: draft.owner === "project" ? { kind: "project" } : { kind: "scope", scopeId: draft.owner },
    effectiveFrom: zonedMidnight(draft.from, timeZone),
    ...(draft.to ? { effectiveTo: zonedMidnight(addDays(draft.to, 1), timeZone) } : {}),
    currency: draft.currency.trim().toUpperCase() || "SGD",
    ratePerKwh: Number(draft.rate),
    ...(draft.basis ? { rateBasis: draft.basis, tax: { name: draft.taxName.trim() || "GST", ratePct: Number(draft.taxPct) } } : {}),
    ...(draft.peak ? {
      timeOfUse: {
        peakRatePerKwh: Number(draft.peak.rate),
        peakWindows: [{ days: WEEK.filter(day => draft.peak!.days.includes(day)), from: draft.peak.from, to: draft.peak.to }],
        holidaysOffPeak: draft.peak.holidaysOffPeak,
      },
    } : {}),
    ...(draft.fixedCharges?.length ? { fixedCharges: draft.fixedCharges } : {}),
    ...(draft.plan ? { plan: draft.plan } : {}),
  }));
}

const money = (currency: string, value: number, digits: number, locale: EnergyIqLocale) => withCurrency(currency, value.toLocaleString(intlLocale(locale), { minimumFractionDigits: digits, maximumFractionDigits: digits }));
function pricePreview(draft: RateDraft, t: Translate<keyof typeof electricityRateMessages.en>, locale: EnergyIqLocale): string {
  const rate = Number(draft.rate), tax = Number(draft.taxPct);
  if (!draft.rate.trim() || !Number.isFinite(rate) || rate <= 0) return t("preview.enterPrice");
  const example = t("example", { kwh: (1000).toLocaleString(intlLocale(locale)), price: money(draft.currency, rate * 1000, 2, locale) });
  if (!draft.basis || !Number.isFinite(tax)) return example;
  const tag = draft.taxName || "GST";
  return draft.basis === "tax_exclusive"
    ? t("preview.withTax", { price: money(draft.currency, rate * (1 + tax / 100), 4, locale), pct: tax, tax: tag, example })
    : t("preview.beforeTax", { price: money(draft.currency, rate / (1 + tax / 100), 4, locale), pct: tax, tax: tag, example });
}

/** Edits the electricity rate on the page; saving makes the new rate live across the app. */
export function ElectricityRateEditor({ projectId, revision, timezone, region, scopeOptions, addNext = false, onSaved, onCancel }: {
  projectId: string; revision?: EnergyTariffScheduleRevisionDto; timezone: string; region?: EnergyProjectRegionDto; scopeOptions: EnergySelectOption[]; addNext?: boolean; onSaved: () => void; onCancel: () => void;
}) {
  const [drafts, setDrafts] = useState<RateDraft[]>(() => {
    const initial = rateDraftsFromRevision(revision, timezone, region);
    return addNext && revision?.entries.length ? [...initial, nextRateDraft(initial, "rate-new-1")] : initial;
  });
  const [counter, setCounter] = useState(2);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const t = useMessages(electricityRateMessages);
  const { locale } = useEnergyIqLocale();
  const today = localDay(new Date().toISOString(), timezone);
  const update = (key: string, patch: Partial<RateDraft>) => setDrafts(current => current.map(draft => draft.key === key ? { ...draft, ...patch } : draft));
  const replace = (key: string, next: (draft: RateDraft) => RateDraft) => setDrafts(current => current.map(draft => draft.key === key ? next(draft) : draft));
  const site = useMessages(newSiteMessages);
  const presets = tariffPresetsFor(region);
  const save = async () => {
    setError("");
    let entries: EnergyTariffScheduleEntryInputDto[];
    try { entries = rateEntriesForSave(drafts, timezone, locale); } catch (reason) { setError(reason instanceof Error ? reason.message : t("error.missing")); return; }
    setSaving(true);
    try { await configApi.publishEnergyTariffSchedule(projectId, { entries }); onSaved(); }
    catch { setError(t("error.saveFailed")); }
    finally { setSaving(false); }
  };
  return <div className={styles.calendarEditor}>
    <p className={styles.editorIntro}>{t("editor.intro")}</p>
    {drafts.map((draft, index) => {
      const state = !draft.from ? "new" : draft.from > today ? "upcoming" : draft.to && draft.to < today ? "ended" : "current";
      const tax = draft.taxName || "GST";
      return <fieldset key={draft.key} className={styles.rateEditorPeriod}>
        <legend>{t("editor.period", { number: index + 1 })}<span>{t(`state.${state}`)}</span></legend>
        {drafts.length > 1 && <button type="button" className={styles.rateEditorRemove} onClick={() => setDrafts(current => current.filter(item => item.key !== draft.key))}>{t("remove")}</button>}
        {presets.length > 0 && <div className={`${styles.rateEditorGrid} ${styles.rateEditorPlan}`}>
          <label><span>{t("plan.label")}</span>
            <select value={draft.plan?.id ?? "custom"} onChange={event => {
              const preset = presets.find(item => item.id === event.target.value);
              if (preset) replace(draft.key, current => draftWithPlan(current, preset));
              else if (event.target.value === "custom") replace(draft.key, draftWithOwnPrice);
            }}>
              {presets.map(preset => <option key={preset.id} value={preset.id}>{site(`plan.${preset.id}`)}</option>)}
              {draft.plan && draft.plan.id !== "custom" && !presets.some(preset => preset.id === draft.plan!.id) && <option value={draft.plan.id}>{draft.plan.label}</option>}
              <option value="custom">{site("plan.custom")}</option>
            </select>
            <small>{t("plan.hint")}</small>
          </label>
        </div>}
        <div className={styles.rateEditorGrid}>
          <label><span>{t("startDate")}</span><input type="date" value={draft.from} onChange={event => update(draft.key, { from: event.target.value })} /></label>
          <label><span>{t("endDate")}</span><input type="date" value={draft.to} min={draft.from || undefined} onChange={event => update(draft.key, { to: event.target.value })} /><small>{t("endDateHint")}</small></label>
          {draft.peak && <label><span>{t("peakPrice")}</span><div className={styles.rateEditorMoney}><b>{draft.currency}</b><input type="number" inputMode="decimal" step="0.0001" min="0" value={draft.peak.rate} onChange={event => update(draft.key, { peak: { ...draft.peak!, rate: event.target.value } })} /></div></label>}
          <label><span>{draft.peak ? t("offPeakPrice") : t("pricePerKwh")}</span><div className={styles.rateEditorMoney}><b>{draft.currency}</b><input type="number" inputMode="decimal" step="0.0001" min="0" placeholder={String(presets[0]?.rate ?? 0.3191)} value={draft.rate} onChange={event => update(draft.key, { rate: event.target.value })} /></div></label>
          <label><span>{t("billBasis")}</span><select value={draft.basis} onChange={event => update(draft.key, { basis: event.target.value as RateDraft["basis"] })}>
            <option value="tax_exclusive">{t("basis.before", { tax })}</option>
            <option value="tax_inclusive">{t("basis.including", { tax })}</option>
            <option value="">{t("basis.notStated")}</option>
          </select></label>
          {draft.basis && <label><span>{t("taxRate", { tax })}</span><div className={styles.rateEditorMoney}><input type="number" inputMode="decimal" step="0.1" min="0" max="100" value={draft.taxPct} onChange={event => update(draft.key, { taxPct: event.target.value })} /><b>%</b></div></label>}
          {scopeOptions.length > 1 && <label><span>{t("appliesTo")}</span><select value={draft.owner} onChange={event => update(draft.key, { owner: event.target.value })}>{scopeOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>}
        </div>
        <label className={styles.rateEditorPeak}><input type="checkbox" checked={Boolean(draft.peak)} onChange={event => update(draft.key, { peak: event.target.checked ? { rate: "", days: WEEK.slice(0, 5), from: "14:00", to: "22:00", holidaysOffPeak: true } : undefined })} />{t("hasPeak")}</label>
        {draft.peak && <div className={styles.rateEditorPeakHours}>
          <span>{t("peakHours")}</span>
          <div className={styles.rateEditorDays}>{WEEK.map(day => <button key={day} type="button" aria-pressed={draft.peak!.days.includes(day)}
            onClick={() => update(draft.key, { peak: { ...draft.peak!, days: draft.peak!.days.includes(day) ? draft.peak!.days.filter(item => item !== day) : WEEK.filter(item => item === day || draft.peak!.days.includes(item)) } })}>{t(`dayShort.${day}`)}</button>)}</div>
          <div className={styles.rateEditorGrid}>
            <label><span>{t("peakStart")}</span><input type="time" step={900} value={draft.peak.from} onChange={event => update(draft.key, { peak: { ...draft.peak!, from: event.target.value } })} /></label>
            <label><span>{t("peakEnd")}</span><input type="time" step={900} value={draft.peak.to} onChange={event => update(draft.key, { peak: { ...draft.peak!, to: event.target.value } })} /></label>
          </div>
          <label className={styles.rateEditorPeak}><input type="checkbox" checked={draft.peak.holidaysOffPeak} onChange={event => update(draft.key, { peak: { ...draft.peak!, holidaysOffPeak: event.target.checked } })} />{t("holidaysOffPeak")}</label>
        </div>}
        <p className={styles.rateEditorPreview}>{pricePreview(draft, t, locale)}</p>
      </fieldset>;
    })}
    <button type="button" className={styles.rateEditorAdd} onClick={() => { setDrafts(current => [...current, nextRateDraft(current, `rate-new-${counter}`)]); setCounter(value => value + 1); }}>{t("addPeriod")}</button>
    {error && <p role="alert" className={styles.editorError}>{error}</p>}
    <div className={styles.editorActions}>
      <button type="button" className={styles.secondaryAction} disabled={saving} onClick={onCancel}>{t("cancel")}</button>
      <button type="button" className={styles.primaryAction} disabled={saving} onClick={() => void save()}>{saving ? t("saving") : t("saveRate")}</button>
    </div>
  </div>;
}
