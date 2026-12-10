"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Area, Bar, CartesianGrid, Cell, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import {
  dateWithDayYear, shortDate, verifiedSavingCo2, verifiedSavingKwh, verifiedSavingMethod, verifiedSavingMoney, verifiedSavingNotes, verifiedSavingStatusLabel, verifiedSavingSummary,
  verifiedSavingLine, type EnergyIqLocale, type VerifiedSavingDay, type VerifiedSavingReport,
} from "@datafoundry/site-report";
import { configApi } from "../../../lib/config-api";
import { ConfirmDialog } from "./confirm-dialog";
import { useEnergyIqLocale, useMessages } from "./energyiq-locale";
import { friendlyErrorMessage } from "./friendly-error";
import { EnergyIcon } from "./icons";
import {
  affectedParts, changeInput, changeProblems, draftFor, draftFromPrefill, latestStart, localToday, MAX_NAME_LENGTH, MAX_NOTE_LENGTH, pickerFrom,
  type ChangeDraft, type ChangePrefill, type ChangeProblem, type Picker, type PickerMeter, type SavingResultDto, type SavingsResultsDto, type SiteChangeDto,
  type SiteChangeInformation, type SiteChangeInput, type SiteChangesDto,
} from "./site-changes-model";
import { siteSavingsMessages } from "./site-savings-messages";
import styles from "./site-savings.module.css";

/**
 * Facility → Savings: the changes made on site (smart lighting, new LED fittings, a timer moved), each with the date
 * it starts, what it affects and what it has saved since: its meters' use against their usual use on the same kind of
 * day in the 4 weeks before (worked out on the server, see verified-savings.ts). Anyone who may change the Facility
 * page may record, edit or remove a change; everyone else sees the list, and people who may read the site's reports
 * see each saving.
 */
export type SavingsState = "loading" | "ready" | "failed" | "none";
type ListSaving = SavingsResultsDto["savings"][number];

export function SiteSavings({ projectId, prefill, onPrefillUsed }: { projectId: string; prefill?: ChangePrefill | null | undefined; onPrefillUsed?: (() => void) | undefined }) {
  const t = useMessages(siteSavingsMessages);
  const [data, setData] = useState<SiteChangesDto | null>(null);
  const [picker, setPicker] = useState<Picker>({ groups: [], ungrouped: [] });
  const [today, setToday] = useState(() => localToday());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<SavingsResultsDto | null>(null);
  const [savingsState, setSavingsState] = useState<SavingsState>("loading");
  const loadsResults = useRef(0);

  // Working out the savings reads months of readings: the list shows at once, and each saving once it is in.
  const loadResults = useCallback(() => {
    const ticket = ++loadsResults.current;
    configApi.savingsResultsRequest<SavingsResultsDto>(projectId, "results").then(value => {
      if (ticket !== loadsResults.current) return;
      setResults(value);
      setSavingsState("ready");
    }).catch(reason => {
      if (ticket !== loadsResults.current) return;
      // People who may not read the site's reports see the changes without their savings.
      setSavingsState((reason as { status?: number } | null)?.status === 403 ? "none" : "failed");
    });
  }, [projectId]);
  useEffect(() => { loadResults(); return () => { loadsResults.current += 1; }; }, [loadResults]);
  const loadSaving = useCallback((id: string) => configApi.savingsResultsRequest<SavingResultDto>(projectId, `${encodeURIComponent(id)}/result`), [projectId]);

  useEffect(() => {
    let live = true;
    Promise.all([
      configApi.listEnergySavingsChecks(projectId),
      configApi.getEnergyProjectInformation<SiteChangeInformation & { timezone?: string }>(projectId).catch(() => null),
    ]).then(([changes, information]) => {
      if (!live) return;
      setPicker(pickerFrom(information));
      if (information?.timezone) setToday(localToday(information.timezone));
      setError(null);
      setData(changes);
    }).catch(reason => { if (live) setError(friendlyErrorMessage(reason, { fallback: t("loadFailed") })); });
    return () => { live = false; };
  }, [projectId, t]);

  const run = async (action: () => Promise<SiteChangesDto>, done: string, failed: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setData(await action());
      setNotice(done);
      setSavingsState("loading");
      loadResults();
      return true;
    } catch (reason) {
      setError(friendlyErrorMessage(reason, { fallback: failed }));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = (input: SiteChangeInput, id?: string) => run(() => id ? configApi.updateEnergySavingsCheck(projectId, id, input) : configApi.createEnergySavingsCheck(projectId, input), t("saved"), t("saveFailed"));
  const remove = (id: string) => run(() => configApi.deleteEnergySavingsCheck(projectId, id), t("removed"), t("removeFailed"));

  if (!data) return <section className={styles.panel}>{error ? <p role="alert" className={styles.error}>{error}</p> : <p role="status" className={styles.quiet}>{t("loading")}</p>}</section>;
  return <SiteSavingsView projectId={projectId} data={data} picker={picker} today={today} busy={busy} error={error} notice={notice} onSave={save} onRemove={remove}
    savings={results?.savings ?? null} savingsState={savingsState} lastDate={results?.lastDate ?? null} loadSaving={loadSaving} prefill={prefill} onPrefillUsed={onPrefillUsed} />;
}

export function SiteSavingsView({ projectId, data, picker, today, busy, error, notice, onSave, onRemove, savings = null, savingsState = "none", lastDate = null, loadSaving, prefill, onPrefillUsed }: {
  projectId: string;
  data: SiteChangesDto;
  picker: Picker;
  today: string;
  busy: boolean;
  error: string | null;
  notice?: string | null;
  onSave: (input: SiteChangeInput, id?: string) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
  /** Each change's verified saving, once worked out. */
  savings?: ListSaving[] | null;
  savingsState?: SavingsState;
  lastDate?: string | null;
  loadSaving?: (id: string) => Promise<SavingResultDto>;
  /** A change suggested from the Analysis savings plan, to record. */
  prefill?: ChangePrefill | null | undefined;
  onPrefillUsed?: (() => void) | undefined;
}) {
  const t = useMessages(siteSavingsMessages);
  const canEdit = data.canEdit;
  // A change suggested from the savings plan opens the form filled in, for people who may record one.
  const [editing, setEditing] = useState<string | null>(() => prefill && canEdit ? "new" : null);
  const [newDraft, setNewDraft] = useState<ChangeDraft | null>(() => prefill && canEdit ? draftFromPrefill(prefill, picker, today) : null);
  const [removing, setRemoving] = useState<SiteChangeDto | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const byChange = new Map((savings ?? []).map(saving => [saving.changeId, saving]));
  const prefilled = useRef(false);
  useEffect(() => {
    if (!prefill || prefilled.current) return;
    prefilled.current = true;
    onPrefillUsed?.();
  }, [prefill, onPrefillUsed]);
  const openChange = opened ? data.checks.find(change => change.id === opened) : undefined;
  if (openChange && loadSaving) {
    return <section className={styles.panel} aria-label={t("title")}>
      <SavingDetail projectId={projectId} change={openChange} picker={picker} today={today} listed={byChange.get(openChange.id) ?? null} lastDate={lastDate} load={loadSaving} onBack={() => setOpened(null)} />
    </section>;
  }
  return (
    <section className={styles.panel} aria-label={t("title")}>
      <header className={styles.header}>
        <div>
          <h3>{t("title")}</h3>
          <p>{t("intro")}</p>
        </div>
        {canEdit && editing === null && <button type="button" className={styles.primary} onClick={() => { setNewDraft(null); setEditing("new"); }}><EnergyIcon name="plus" className="h-4 w-4" />{t("addButton")}</button>}
      </header>
      {error && <p role="alert" className={styles.error}><EnergyIcon name="alert" className="h-4 w-4" />{error}</p>}
      {notice && !error && <p role="status" className={styles.quiet}>{notice}</p>}
      {savingsState === "failed" && data.checks.length > 0 && <p role="status" className={styles.quiet}>{t("resultFailed")}</p>}
      {canEdit && editing === "new" && <ChangeForm title={t("addTitle")} initial={newDraft ?? draftFor(null, today)} picker={picker} today={today} busy={busy}
        onCancel={() => setEditing(null)} onSave={async input => { if (await onSave(input)) setEditing(null); }} />}
      {data.checks.length === 0 && editing !== "new" && <p className={styles.empty}>{canEdit ? t("empty") : t("emptyReadOnly")}</p>}
      <div className={styles.list}>
        {data.checks.map(change => canEdit && editing === change.id
          ? <ChangeForm key={change.id} title={t("editTitle")} initial={draftFor(change, today)} picker={picker} today={today} busy={busy}
            onCancel={() => setEditing(null)} onSave={async input => { if (await onSave(input, change.id)) setEditing(null); }} />
          : <ChangeCard key={change.id} projectId={projectId} change={change} picker={picker} today={today} canEdit={canEdit && editing === null} busy={busy}
            saving={byChange.get(change.id) ?? null} savingsState={savingsState} onOpen={loadSaving ? () => setOpened(change.id) : undefined}
            onEdit={() => setEditing(change.id)} onRemove={() => setRemoving(change)} />)}
      </div>
      {removing && <ConfirmDialog title={t("removeTitle", { name: removing.name })} body={t("removeBody")} confirmLabel={t("remove")} cancelLabel={t("cancel")} destructive busy={busy}
        onCancel={() => setRemoving(null)} onConfirm={() => void onRemove(removing.id).then(() => setRemoving(null))} />}
    </section>
  );
}

/** What a change affects, in a few words: "Whole site", "Block 264E, Pavilion lights", "… and 3 more". */
function useScopeText(change: SiteChangeDto, picker: Picker): string {
  const t = useMessages(siteSavingsMessages);
  const parts = affectedParts(change.meterIds, picker);
  const names = [...parts.groups, ...parts.meters];
  return parts.site ? t("scopeSite") : names.length > 3 ? t("scopeMore", { names: names.slice(0, 3).join(", "), count: names.length - 3 }) : names.join(", ");
}

const withDays = (saving: ListSaving | VerifiedSavingReport): VerifiedSavingReport => "days" in saving ? saving : { ...saving, days: [] };

/** "Saving confirmed", "Too early to tell": a word and a colour, never the colour alone. */
function StatusBadge({ status, locale }: { status: VerifiedSavingReport["status"]; locale: EnergyIqLocale }) {
  return <span className={styles.badge} data-status={status}>{verifiedSavingStatusLabel(status, locale)}</span>;
}

function ChangeCard({ projectId, change, picker, today, canEdit, busy, saving, savingsState, onOpen, onEdit, onRemove }: {
  projectId: string; change: SiteChangeDto; picker: Picker; today: string; canEdit: boolean; busy: boolean;
  saving: ListSaving | null; savingsState: SavingsState; onOpen?: (() => void) | undefined; onEdit: () => void; onRemove: () => void;
}) {
  const t = useMessages(siteSavingsMessages);
  const { locale } = useEnergyIqLocale();
  const scope = useScopeText(change, picker);
  return (
    <article className={styles.card} aria-label={change.name}>
      <header className={styles.cardHeader}>
        <div>
          <h4>{change.name}</h4>
          <p>{t(change.changeDate > today ? "starts" : "started", { date: dateWithDayYear(change.changeDate, locale) })} · {scope}</p>
          {change.note && <p className={styles.quiet}>{change.note}</p>}
        </div>
        {canEdit && <div className={styles.cardActions}>
          <button type="button" className={styles.ghost} disabled={busy} aria-label={t("editNamed", { name: change.name })} onClick={onEdit}>{t("edit")}</button>
          <button type="button" className={styles.ghost} disabled={busy} aria-label={t("removeNamed", { name: change.name })} onClick={onRemove}>{t("remove")}</button>
        </div>}
      </header>
      {savingsState === "loading" && !saving && <p role="status" className={styles.quiet}>{t("resultLoading")}</p>}
      {saving && <div className={styles.result}>
        <StatusBadge status={saving.status} locale={locale} />
        <p>{verifiedSavingLine(withDays(saving), locale)}</p>
      </div>}
      <div className={styles.cardLinks}>
        {saving && onOpen && <button type="button" className={styles.linkButton} aria-label={t("seeSavingNamed", { name: change.name })} onClick={onOpen}>{t("seeSaving")} →</button>}
        <Link className={styles.link} href={`/energyiq/analysis?${new URLSearchParams({ projectId, section: "story-change" })}`}>{t("seeResult")} →</Link>
      </div>
    </article>
  );
}

/**
 * One change's verified saving: the figures and their range, the plain summary, each day since the change (expected
 * against measured, with the usual range), the notes and how it is worked out. Shows the summary from the list at
 * once and the days once they are in.
 */
function SavingDetail({ projectId, change, picker, today, listed, lastDate, load, onBack }: {
  projectId: string; change: SiteChangeDto; picker: Picker; today: string; listed: ListSaving | null; lastDate: string | null;
  load: (id: string) => Promise<SavingResultDto>; onBack: () => void;
}) {
  const t = useMessages(siteSavingsMessages);
  const { locale } = useEnergyIqLocale();
  const scope = useScopeText(change, picker);
  const [detail, setDetail] = useState<SavingResultDto | null>(null);
  const [failed, setFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let live = true;
    load(change.id).then(value => { if (live) setDetail(value); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [change.id, load]);
  useEffect(() => { heading.current?.focus(); }, []);
  const saving = detail?.saving ?? (listed ? withDays(listed) : null);
  const notes = saving ? verifiedSavingNotes(saving, locale) : [];
  const method = saving ? verifiedSavingMethod(saving, locale) : "";
  const until = detail?.lastDate ?? lastDate;
  return <article className={styles.detail} aria-label={change.name}>
    <button type="button" className={styles.back} onClick={onBack}><EnergyIcon name="chevron" className="h-4 w-4 rotate-180" />{t("back")}</button>
    <header className={styles.detailHeader}>
      <div>
        <h3 ref={heading} tabIndex={-1}>{change.name}</h3>
        <p>{t(change.changeDate > today ? "starts" : "started", { date: dateWithDayYear(change.changeDate, locale) })} · {scope}</p>
        {change.note && <p className={styles.quiet}>{change.note}</p>}
      </div>
      {saving && <StatusBadge status={saving.status} locale={locale} />}
    </header>
    {!saving && !failed && <p role="status" className={styles.quiet}>{t("detailLoading")}</p>}
    {!saving && failed && <p role="alert" className={styles.error}>{t("detailFailed")}</p>}
    {saving && <>
      <Tiles saving={saving} locale={locale} />
      <p className={styles.summary}>{verifiedSavingSummary(saving, locale)}</p>
      {detail ? <DailyChart saving={detail.saving} locale={locale} /> : !failed && saving.figures && <p role="status" className={styles.quiet}>{t("detailLoading")}</p>}
      {failed && <p role="alert" className={styles.error}>{t("detailFailed")}</p>}
      {notes.length > 0 && <ul className={styles.notes}>{notes.map(note => <li key={note}>{note}</li>)}</ul>}
      {method && <details className={styles.how}>
        <summary>{t("howTitle")}</summary>
        <p>{method}</p>
        {until && <p>{t("lastReading", { date: dateWithDayYear(until, locale) })}</p>}
      </details>}
    </>}
    <Link className={styles.link} href={`/energyiq/analysis?${new URLSearchParams({ projectId, section: "story-change" })}`}>{t("seeResult")} →</Link>
  </article>;
}

/** The headline figures: what was saved (or used on top), what it is worth, the carbon and the share; plain totals while it is unclear. */
function Tiles({ saving, locale }: { saving: VerifiedSavingReport; locale: EnergyIqLocale }) {
  const t = useMessages(siteSavingsMessages);
  const figures = saving.figures;
  if (!figures || saving.status === "too_early" || saving.status === "upcoming" || saving.status === "no_baseline") return null;
  const money = figures.money;
  const range = (low: string, high: string) => t("tileRange", { low, high });
  const days = t("tileDays", { count: saving.after.days });
  const tiles: Array<{ label: string; value: string; sub?: string }> = saving.status === "saving" ? [
    { label: t("tileSaved"), value: verifiedSavingKwh(figures.savedKwh), sub: range(verifiedSavingKwh(figures.lowKwh), verifiedSavingKwh(figures.highKwh)) },
    ...(money ? [{ label: t("tileWorth"), value: verifiedSavingMoney(money.savedCost, money.currency), sub: range(verifiedSavingMoney(money.lowCost, money.currency), verifiedSavingMoney(money.highCost, money.currency)) }] : []),
    ...(figures.carbon && figures.carbon.savedKg >= 0.5 ? [{ label: t("tileCarbon"), value: verifiedSavingCo2(figures.carbon.savedKg, locale) }] : []),
    ...(figures.savedPct != null ? [{ label: t("tileShare"), value: `${percent(figures.savedPct)}%`, sub: days }] : []),
  ] : saving.status === "increase" ? [
    { label: t("tileMore"), value: verifiedSavingKwh(figures.savedKwh), sub: range(verifiedSavingKwh(-figures.highKwh), verifiedSavingKwh(-figures.lowKwh)) },
    ...(money ? [{ label: t("tileExtraCost"), value: verifiedSavingMoney(money.savedCost, money.currency) }] : []),
    ...(figures.savedPct != null ? [{ label: t("tileShare"), value: `+${percent(figures.savedPct)}%`, sub: days }] : []),
  ] : [
    { label: t("tileExpected"), value: verifiedSavingKwh(figures.expectedKwh), sub: days },
    { label: t("tileMeasured"), value: verifiedSavingKwh(figures.measuredKwh) },
  ];
  return <dl className={styles.tiles}>
    {tiles.map(tile => <div key={tile.label} className={styles.tile}>
      <dt>{tile.label}</dt>
      <dd>{tile.value}</dd>
      {tile.sub && <dd className={styles.tileSub}>{tile.sub}</dd>}
    </div>)}
  </dl>;
}

const percent = (value: number) => Math.abs(value).toLocaleString("en-SG", { maximumFractionDigits: Math.abs(value) < 10 ? 1 : 0 });

const MEASURED_FILL = "#2f8f68", RANGE_FILL = "#94a3b8", LEFT_OUT_OPACITY = 0.32;
type ChartRow = { date: string; band: [number, number] | null; expected: number | null; measured: number | null; day: VerifiedSavingDay };

/** Each day since the change: the usual range (shaded), what was expected without the change (dashed) and what was measured (bars). */
function DailyChart({ saving, locale }: { saving: VerifiedSavingReport; locale: EnergyIqLocale }) {
  const t = useMessages(siteSavingsMessages);
  const rows: ChartRow[] = saving.days.map(day => ({
    date: day.date, band: day.lowKwh != null && day.highKwh != null ? [day.lowKwh, day.highKwh] : null, expected: day.expectedKwh, measured: day.measuredKwh, day,
  }));
  if (!rows.length || !rows.some(row => row.expected != null || row.measured != null)) return null;
  return <figure className={styles.chart}>
    <figcaption>{t("chartTitle")}</figcaption>
    <div role="img" aria-label={`${t("chartTitle")}: ${verifiedSavingSummary(saving, locale)}`} className={styles.chartBox}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="date" interval="preserveStartEnd" minTickGap={28} tickFormatter={(date: string) => shortDate(date, locale)} stroke="#64748b" tick={{ fontSize: 10 }} />
          <YAxis width={44} stroke="#64748b" tick={{ fontSize: 10 }} tickFormatter={(value: number) => value.toLocaleString("en-SG", { maximumFractionDigits: value < 10 ? 1 : 0 })} />
          <Tooltip cursor={{ fill: "rgba(148, 163, 184, 0.14)" }} content={props => <DayTip active={props.active} row={props.payload?.[0]?.payload as ChartRow | undefined} locale={locale} />} />
          <Area dataKey="band" stroke="none" fill={RANGE_FILL} fillOpacity={0.28} isAnimationActive={false} activeDot={false} />
          <Bar dataKey="measured" isAnimationActive={false} radius={[2, 2, 0, 0]} maxBarSize={22}>
            {rows.map(row => <Cell key={row.date} fill={MEASURED_FILL} fillOpacity={row.day.counted ? 1 : LEFT_OUT_OPACITY} />)}
          </Bar>
          <Line dataKey="expected" stroke="#0f172a" strokeWidth={1.75} strokeDasharray="6 4" dot={false} activeDot={false} isAnimationActive={false} connectNulls={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
    <ul className={styles.legend}>
      <li><span aria-hidden className={styles.swatchLine} />{t("legendExpected")}</li>
      <li><span aria-hidden className={styles.swatch} style={{ background: RANGE_FILL, opacity: 0.5 }} />{t("legendRange")}</li>
      <li><span aria-hidden className={styles.swatch} style={{ background: MEASURED_FILL }} />{t("legendMeasured")}</li>
      {saving.days.some(day => !day.counted && day.measuredKwh != null) && <li><span aria-hidden className={styles.swatch} style={{ background: MEASURED_FILL, opacity: LEFT_OUT_OPACITY }} />{t("legendLeftOut")}</li>}
    </ul>
  </figure>;
}

function DayTip({ active, row, locale }: { active?: boolean | undefined; row: ChartRow | undefined; locale: EnergyIqLocale }) {
  const t = useMessages(siteSavingsMessages);
  if (!active || !row) return null;
  const day = row.day;
  return <div className={styles.tip}>
    <p className={styles.tipDate}>{dateWithDayYear(day.date, locale)}</p>
    {day.expectedKwh != null && <p>{t("tipExpected", { kwh: verifiedSavingKwh(day.expectedKwh) })}</p>}
    {day.lowKwh != null && day.highKwh != null && <p>{t("tipRange", { low: verifiedSavingKwh(day.lowKwh), high: verifiedSavingKwh(day.highKwh) })}</p>}
    <p>{day.measuredKwh != null ? t("tipMeasured", { kwh: verifiedSavingKwh(day.measuredKwh) }) : t("tipNoReading")}</p>
    {!day.counted && <p className={styles.quiet}>{day.left === "no_like_day" ? t("tipNoLikeDay") : t("tipMissing")}</p>}
  </div>;
}

const PROBLEM_TEXT: Record<ChangeProblem, "problemName" | "problemDate" | "problemDateAhead" | "problemMeters" | "problemExpected"> = { name: "problemName", date: "problemDate", dateAhead: "problemDateAhead", meters: "problemMeters", expected: "problemExpected" };

function ChangeForm({ title, initial, picker, today, busy, onCancel, onSave }: {
  title: string; initial: ChangeDraft; picker: Picker; today: string; busy: boolean; onCancel: () => void; onSave: (input: SiteChangeInput) => Promise<void>;
}) {
  const t = useMessages(siteSavingsMessages);
  const [draft, setDraft] = useState(initial);
  const [tried, setTried] = useState(false);
  const problems = changeProblems(draft, today);
  const shown = tried ? problems : [];
  const problem = (kind: ChangeProblem) => shown.includes(kind) ? <small role="alert" className={styles.bad}>{t(PROBLEM_TEXT[kind])}</small> : null;
  const set = (patch: Partial<ChangeDraft>) => setDraft(current => ({ ...current, ...patch }));
  const toggle = (ids: string[], on: boolean) => setDraft(current => ({ ...current, meterIds: on ? [...new Set([...current.meterIds, ...ids])] : current.meterIds.filter(id => !ids.includes(id)) }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (problems.length) return;
    await onSave(changeInput(draft));
  };
  const meterBox = (meter: PickerMeter) => <label key={meter.id} className={styles.choice}>
    <input type="checkbox" checked={draft.meterIds.includes(meter.id)} onChange={event => toggle([meter.id], event.target.checked)} />
    <span title={meter.name}>{meter.name}</span>
  </label>;
  return (
    <form className={styles.add} onSubmit={event => void submit(event)} aria-label={title} noValidate>
      <h4>{title}</h4>
      <div className={styles.grid}>
        <label className={styles.field}><span>{t("fieldName")}</span>
          <input maxLength={MAX_NAME_LENGTH} autoFocus value={draft.name} onChange={event => set({ name: event.target.value })} placeholder={t("namePlaceholder")} aria-label={t("fieldName")} aria-invalid={shown.includes("name")} />
          {problem("name")}
        </label>
        <label className={styles.field}><span>{t("fieldDate")}</span>
          <input type="date" max={latestStart(today)} value={draft.changeDate} onChange={event => set({ changeDate: event.target.value })} aria-label={t("fieldDate")} aria-invalid={shown.includes("date") || shown.includes("dateAhead")} />
          <small className={styles.hint}>{t("dateHint")}</small>
          {problem("date")}{problem("dateAhead")}
        </label>
      </div>
      <fieldset className={styles.devices}>
        <legend>{t("fieldAffects")}</legend>
        <label className={styles.choice}><input type="radio" name="affects" checked={draft.whole} onChange={() => set({ whole: true })} />{t("affectsSite")}</label>
        <label className={styles.choice}><input type="radio" name="affects" checked={!draft.whole} onChange={() => set({ whole: false })} />{t("affectsSome")}</label>
        {!draft.whole && <div className={styles.pickList}>
          {picker.groups.map(group => <div key={group.id} className={styles.group}>
            <GroupBox name={t("groupAll", { name: group.name, count: group.meters.length })} ids={group.meters.map(meter => meter.id)} chosen={draft.meterIds} onToggle={toggle} />
            <div className={styles.groupMeters}>{group.meters.map(meterBox)}</div>
          </div>)}
          {picker.ungrouped.length > 0 && <div className={styles.group}>
            {picker.groups.length > 0 && <p className={styles.groupTitle}>{t("ungrouped")}</p>}
            <div className={picker.groups.length ? styles.groupMeters : undefined}>{picker.ungrouped.map(meterBox)}</div>
          </div>}
          {!picker.groups.length && !picker.ungrouped.length && <p className={styles.quiet}>{t("noMeters")}</p>}
        </div>}
        {problem("meters")}
      </fieldset>
      <div className={styles.grid}>
        <label className={styles.field}><span>{t("fieldNote")}</span><input maxLength={MAX_NOTE_LENGTH} value={draft.note} onChange={event => set({ note: event.target.value })} aria-label={t("fieldNote")} /></label>
        <label className={styles.field}><span>{t("fieldExpected")}</span>
          <input inputMode="decimal" value={draft.expected ?? ""} onChange={event => set({ expected: event.target.value })} aria-label={t("fieldExpected")} aria-invalid={shown.includes("expected")} />
          <small className={styles.hint}>{t("expectedHint")}</small>
          {problem("expected")}
        </label>
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} onClick={onCancel}>{t("cancel")}</button>
        <button type="submit" className={styles.primary} disabled={busy}>{t("save")}</button>
      </div>
    </form>
  );
}

/** "All of Block 264E": ticked when every meter in the group is, half-ticked when some are. */
function GroupBox({ name, ids, chosen, onToggle }: { name: string; ids: string[]; chosen: string[]; onToggle: (ids: string[], on: boolean) => void }) {
  const box = useRef<HTMLInputElement>(null);
  const picked = ids.filter(id => chosen.includes(id)).length;
  const all = ids.length > 0 && picked === ids.length;
  useEffect(() => { if (box.current) box.current.indeterminate = picked > 0 && !all; }, [picked, all]);
  return <label className={`${styles.choice} ${styles.groupTitle}`}>
    <input ref={box} type="checkbox" checked={all} onChange={event => onToggle(ids, event.target.checked)} />
    <span title={name}>{name}</span>
  </label>;
}
