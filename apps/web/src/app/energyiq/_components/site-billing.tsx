"use client";

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";

import { dateWithDayYear } from "@datafoundry/site-report";
import {
  configApi,
  ConfigApiError,
  type EnergyBillingCommonAreaDto,
  type EnergyBillingEmailResultDto,
  type EnergyBillingInvoiceDto,
  type EnergyBillingMonthDto,
  type EnergyBillingOverviewDto,
  type EnergyBillingPaymentDto,
  type EnergyBillingRoomDto,
  type EnergyBillingTenantDto,
} from "../../../lib/config-api";
import { ConfirmDialog } from "./confirm-dialog";
import { useEnergyIqLocale, useMessages } from "./energyiq-locale";
import type { Translate, Translations } from "./energyiq-messages";
import { friendlyErrorMessage } from "./friendly-error";
import { EnergyIcon } from "./icons";
import {
  areaDraft, areaInput, areaProblems, billingMonthChoices, invoiceEmailAddress, MAX_LOGO_BYTES, meterNames, monthPaymentTotals, paymentDraft,
  paymentInput, paymentProblems, readFileAsDataUrl, roomDraft, roomInput, roomProblems, settingsDraft, settingsInput, settingsProblems,
  tenantDraft, tenantInput, tenantProblems,
  billingMonthRows, draftIssueDay, draftOutOfDate, draftPeriodOver, metersInUse,
  type AreaDraft, type PaymentDraft, type RoomDraft, type SettingsDraft, type TenantDraft,
} from "./site-billing-model";
import { siteBillingMessages } from "./site-billing-messages";
import { pickerFrom, type Picker, type SiteChangeInformation } from "./site-changes-model";
import styles from "./site-billing.module.css";

type Section = "invoices" | "outstanding" | "tenants" | "rooms" | "settings";
type T = Translate<BillingMessageKey>;
type BillingMessageKey = typeof siteBillingMessages extends Translations<infer K> ? K : never;
type Run = <R>(action: () => Promise<R>, done?: string | ((result: R) => string)) => Promise<R | undefined>;

/** Billing refusals worth saying in their own words rather than as a general failure. */
const BILLING_ERRORS: Array<[RegExp, BillingMessageKey]> = [
  [/ENERGYIQ_BILLING_PAYMENT_OVER_OUTSTANDING/, "errPaymentTooMuch"],
  [/ENERGYIQ_BILLING_PAYMENT_DATE_INVALID/, "errPaymentDate"],
  [/ENERGYIQ_BILLING_INVOICE_HAS_PAYMENTS/, "errHasPayments"],
  [/ENERGYIQ_BILLING_EMAIL_NOT_SET_UP/, "emailOff"],
  [/ENERGYIQ_BILLING_METER_IN_USE/, "errMeterInUse"],
  [/ENERGYIQ_BILLING_ROOM_FULL/, "errRoomFull"],
  [/ENERGYIQ_BILLING_BEDS_BELOW_TENANTS/, "errBedsBelowTenants"],
  [/ENERGYIQ_BILLING_PERIOD_OPEN/, "errPeriodOpen"],
  [/ENERGYIQ_BILLING_DRAFTS_CHANGED/, "errDraftsChanged"],
];
const billingError = (reason: unknown, t: T): string | null => {
  const text = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  const match = BILLING_ERRORS.find(([pattern]) => pattern.test(text));
  return match ? t(match[1]) : null;
};

const money = (currency: string, value: number) => `${currency} ${value.toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** A stored instant as the reader's local calendar date. */
const localDay = (instant: string) => {
  const at = new Date(instant);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
};

/** One sentence on what happened when invoices were emailed. */
const emailNotice = (result: EnergyBillingEmailResultDto, t: T): string => {
  if (result.mode === "off") return t("emailOffAfterIssue");
  const sent = result.sent.length;
  const parts = [
    sent === 0 ? "" : result.mode === "test" ? (sent === 1 ? t("emailSavedOne") : t("emailSaved", { count: sent })) : (sent === 1 ? t("emailSentOne") : t("emailSent", { count: sent })),
    result.noEmail.length ? t("emailNoAddressList", { names: result.noEmail.map(item => item.tenantName).join(", ") }) : "",
    result.failed.length ? t("emailFailedList", { names: result.failed.map(item => item.tenantName).join(", ") }) : "",
  ];
  return parts.filter(Boolean).join(" ");
};

/**
 * Facility → Billing: bill tenants for their rooms' electricity from the site's readings. Settings (who bills and at
 * what price), rooms with their meters and shared areas, tenants with their dates, and each month's invoices: worked
 * out, prepared as drafts, issued with numbers, downloaded as PDFs. Only people who may change the site see any of it.
 */
export function SiteBilling({ projectId }: { projectId: string }) {
  const t = useMessages(siteBillingMessages);
  const [data, setData] = useState<EnergyBillingOverviewDto | null>(null);
  const [picker, setPicker] = useState<Picker>({ groups: [], ungrouped: [] });
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.all([
      configApi.getEnergyBilling(projectId),
      configApi.getEnergyProjectInformation<SiteChangeInformation>(projectId).catch(() => null),
    ]).then(([overview, information]) => {
      if (!live) return;
      setPicker(pickerFrom(information));
      setData(overview);
    }).catch(reason => {
      if (!live) return;
      if (reason instanceof ConfigApiError && reason.status === 403) setForbidden(true);
      else setError(friendlyErrorMessage(reason, { fallback: t("loadFailed") }));
    });
    return () => { live = false; };
  }, [projectId, t]);

  if (forbidden) return <section className={styles.panel}><p className={styles.quiet}>{t("forbidden")}</p></section>;
  if (!data) return <section className={styles.panel}>{error ? <p role="alert" className={styles.error}>{error}</p> : <p role="status" className={styles.quiet}>{t("loading")}</p>}</section>;
  return <SiteBillingView projectId={projectId} data={data} picker={picker} onChange={setData} />;
}

export function SiteBillingView({ projectId, data, picker, onChange }: {
  projectId: string;
  data: EnergyBillingOverviewDto;
  picker: Picker;
  onChange: (next: EnergyBillingOverviewDto) => void;
}) {
  const t = useMessages(siteBillingMessages);
  const [section, setSection] = useState<Section>(data.settings ? "invoices" : "settings");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run: Run = async (action, done) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      const message = typeof done === "function" ? done(result) : done;
      if (message) setNotice(message);
      return result;
    } catch (reason) {
      setError(billingError(reason, t) ?? friendlyErrorMessage(reason, { fallback: t("saveFailed") }));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  const save = async (action: () => Promise<EnergyBillingOverviewDto>, done = t("saved")) => {
    const next = await run(action, done);
    if (next) onChange(next);
    return Boolean(next);
  };
  const sections: Array<[Section, string]> = [
    ["invoices", t("sectionInvoices")], ...(data.settings ? [["outstanding", t("sectionOutstanding")] as [Section, string]] : []),
    ["tenants", t("sectionTenants")], ["rooms", t("sectionRooms")], ["settings", t("sectionSettings")],
  ];
  return (
    <section className={styles.panel} aria-label={t("title")}>
      <header className={styles.header}>
        <div><h3>{t("title")}</h3><p>{t("intro")}</p></div>
      </header>
      <nav className={styles.sections} aria-label={t("sections")}>
        {sections.map(([id, label]) => <button key={id} type="button" aria-pressed={section === id} onClick={() => { setSection(id); setNotice(null); setError(null); }}>{label}</button>)}
      </nav>
      {!data.settings && section !== "settings" && <p className={styles.note}>{t("setUpFirst")}</p>}
      {error && <p role="alert" className={styles.error}><EnergyIcon name="alert" className="h-4 w-4" />{error}</p>}
      {notice && !error && <p role="status" className={styles.quiet}>{notice}</p>}
      {section === "settings" && <SettingsSection data={data} busy={busy} onSave={draft => save(() => configApi.saveEnergyBillingSettings(projectId, settingsInput(draft)))} t={t} />}
      {section === "rooms" && <RoomsSection data={data} picker={picker} busy={busy} t={t}
        onSave={(kind, input, id) => save(() => configApi.saveEnergyBillingItem(projectId, kind, input, id))}
        onRemove={(kind, id) => save(() => configApi.deleteEnergyBillingItem(projectId, kind, id), t("removed"))} />}
      {section === "tenants" && <TenantsSection data={data} busy={busy} t={t}
        onSave={(input, id) => save(() => configApi.saveEnergyBillingItem(projectId, "tenants", input, id))}
        onRemove={id => save(() => configApi.deleteEnergyBillingItem(projectId, "tenants", id), t("removed"))} />}
      {section === "invoices" && data.settings && <InvoicesSection projectId={projectId} data={data} picker={picker} busy={busy} run={run} t={t} />}
      {section === "outstanding" && data.settings && <OutstandingSection projectId={projectId} data={data} onChange={onChange} t={t} />}
    </section>
  );
}

function Field({ label, hint, problem, children }: { label: string; hint?: string; problem?: string | null; children: ReactNode }) {
  return <label className={styles.field}><span>{label}</span>{children}{hint && <small className={styles.hint}>{hint}</small>}{problem && <small role="alert" className={styles.bad}>{problem}</small>}</label>;
}

function SettingsSection({ data, busy, onSave, t }: { data: EnergyBillingOverviewDto; busy: boolean; onSave: (draft: SettingsDraft) => Promise<boolean>; t: T }) {
  const [draft, setDraft] = useState(() => settingsDraft(data));
  const [tried, setTried] = useState(false);
  const [logoProblem, setLogoProblem] = useState<string | null>(null);
  const problems = settingsProblems(draft);
  const shown = tried ? problems : [];
  const set = (patch: Partial<SettingsDraft>) => setDraft(current => ({ ...current, ...patch }));
  const peakHours = data.sitePeakWindows.map(window => `${window.days.map(day => day.slice(0, 3)).join(", ")} ${window.from}–${window.to}`).join("; ");
  const hasPeak = data.sitePeakWindows.length > 0;
  const chooseLogo = async (file: File | undefined) => {
    setLogoProblem(null);
    if (!file) return;
    if (file.type !== "image/png" && file.type !== "image/jpeg") { setLogoProblem(t("logoWrongType")); return; }
    if (file.size > MAX_LOGO_BYTES) { setLogoProblem(t("logoTooBig")); return; }
    set({ logoDataUrl: await readFileAsDataUrl(file) });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (problems.length) return;
    await onSave(draft);
  };
  const next = data.settings ? `${draft.invoicePrefix.trim()}${String(data.settings.nextInvoiceNumber).padStart(5, "0")}` : `${draft.invoicePrefix.trim()}00001`;
  return (
    <form className={styles.form} onSubmit={event => void submit(event)} aria-label={t("settingsTitle")} noValidate>
      <h4>{t("settingsTitle")}</h4>
      <div className={styles.grid}>
        <Field label={t("issuerName")} problem={shown.includes("issuer") ? t("problemIssuer") : null}>
          <input value={draft.issuerName} maxLength={120} onChange={event => set({ issuerName: event.target.value })} aria-invalid={shown.includes("issuer")} />
        </Field>
        <Field label={t("logo")} hint={t("logoHint")} problem={logoProblem}>
          <div className={styles.logoRow}>
            {draft.logoDataUrl && <img src={draft.logoDataUrl} alt="" className={styles.logo} />}
            <input type="file" accept="image/png,image/jpeg" aria-label={t("logoChoose")} onChange={event => void chooseLogo(event.target.files?.[0])} />
            {draft.logoDataUrl && <button type="button" className={styles.ghost} onClick={() => set({ logoDataUrl: null })}>{t("logoRemove")}</button>}
          </div>
        </Field>
      </div>
      <Field label={t("issuerDetails")} hint={t("issuerDetailsHint")}>
        <textarea rows={3} maxLength={600} value={draft.issuerDetails} onChange={event => set({ issuerDetails: event.target.value })} />
      </Field>
      <div className={styles.grid}>
        <Field label={t("currency")} problem={shown.includes("currency") ? t("problemCurrency") : null}>
          <input value={draft.currency} maxLength={3} onChange={event => set({ currency: event.target.value.toUpperCase() })} aria-invalid={shown.includes("currency")} />
        </Field>
        <Field label={hasPeak ? t("priceOffPeak") : t("price")} hint={t("priceHint")} problem={shown.includes("price") ? t("problemPrice") : null}>
          <input inputMode="decimal" value={draft.price} onChange={event => set({ price: event.target.value })} aria-invalid={shown.includes("price")} />
        </Field>
        {hasPeak && <Field label={t("pricePeak")} hint={data.siteHolidaysOffPeak ? t("peakHintWithHolidays", { hours: peakHours }) : t("peakHint", { hours: peakHours })} problem={shown.includes("peakPrice") ? t("problemPrice") : null}>
          <input inputMode="decimal" value={draft.peakPrice} onChange={event => set({ peakPrice: event.target.value })} aria-invalid={shown.includes("peakPrice")} />
        </Field>}
        <Field label={t("invoicePrefix")} hint={t("nextNumber", { number: next })}>
          <input value={draft.invoicePrefix} maxLength={20} onChange={event => set({ invoicePrefix: event.target.value })} />
        </Field>
        <Field label={t("paymentTerms")}>
          <input inputMode="numeric" value={draft.paymentTermsDays} onChange={event => set({ paymentTermsDays: event.target.value })} />
        </Field>
      </div>
      <Field label={t("paymentNote")}>
        <textarea rows={2} maxLength={600} value={draft.paymentNote} placeholder={t("paymentNotePlaceholder")} onChange={event => set({ paymentNote: event.target.value })} />
      </Field>
      <label className={styles.check}><input type="checkbox" checked={draft.monthlyDrafts} onChange={event => set({ monthlyDrafts: event.target.checked })} />
        <span><strong>{t("monthlyDrafts")}</strong><small className={styles.hint}>{t("monthlyDraftsHint")}</small></span></label>
      <label className={styles.check}><input type="checkbox" checked={draft.monthlyDrafts && draft.autoIssue} disabled={!draft.monthlyDrafts} onChange={event => set({ autoIssue: event.target.checked })} />
        <span><strong>{t("autoIssue")}</strong><small className={styles.hint}>{t("autoIssueHint")}</small></span></label>
      <label className={styles.check}><input type="checkbox" checked={draft.emailOnIssue} onChange={event => set({ emailOnIssue: event.target.checked })} />
        <span><strong>{t("emailOnIssue")}</strong><small className={styles.hint}>{t("emailOnIssueHint")}</small>
          {data.emailMode !== "smtp" && <small className={styles.hint}>{data.emailMode === "test" ? t("emailTestMode") : t("emailOff")}</small>}</span></label>
      <div className={styles.actions}><button type="submit" className={styles.primary} disabled={busy}>{t("save")}</button></div>
    </form>
  );
}

/** `used` names the other room or shared area that already bills a meter: it cannot be ticked twice. */
function MeterChoices({ picker, chosen, used, onToggle, t }: { picker: Picker; chosen: string[]; used: Map<string, string>; onToggle: (id: string, on: boolean) => void; t: T }) {
  const box = (meter: { id: string; name: string }) => {
    const place = chosen.includes(meter.id) ? undefined : used.get(meter.id);
    return <label key={meter.id} className={styles.choice}>
      <input type="checkbox" checked={chosen.includes(meter.id)} disabled={place !== undefined} onChange={event => onToggle(meter.id, event.target.checked)} />
      <span title={meter.name}>{meter.name}{place !== undefined && <small className={styles.hint}> ({t("meterUsedBy", { place })})</small>}</span>
    </label>;
  };
  if (!picker.groups.length && !picker.ungrouped.length) return <p className={styles.quiet}>{t("noMeters")}</p>;
  return <div className={styles.pickList}>
    {picker.groups.map(group => <div key={group.id} className={styles.group}><p className={styles.groupTitle}>{group.name}</p><div className={styles.choices}>{group.meters.map(box)}</div></div>)}
    {picker.ungrouped.length > 0 && <div className={styles.choices}>{picker.ungrouped.map(box)}</div>}
  </div>;
}

function RoomsSection({ data, picker, busy, onSave, onRemove, t }: {
  data: EnergyBillingOverviewDto; picker: Picker; busy: boolean; t: T;
  onSave: (kind: "rooms" | "common-areas", input: ReturnType<typeof roomInput> | ReturnType<typeof areaInput>, id?: string) => Promise<boolean>;
  onRemove: (kind: "rooms" | "common-areas", id: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ kind: "rooms" | "common-areas"; id: string; name: string } | null>(null);
  const names = useMemo(() => meterNames(picker), [picker]);
  const roomNames = new Map(data.rooms.map(room => [room.id, room.name]));
  const meterList = (ids: string[]) => ids.map(id => names.get(id) ?? id).join(", ");
  const done = (saved: boolean) => { if (saved) setEditing(null); };
  const usedBy = (ownId?: string) => metersInUse([...data.rooms, ...data.commonAreas], ownId);
  return <>
    <div className={styles.block}>
      <div className={styles.blockHeader}><div><h4>{t("roomsTitle")}</h4><p>{t("roomsIntro")}</p></div>
        {editing === null && <button type="button" className={styles.primary} onClick={() => setEditing("room:new")}><EnergyIcon name="plus" className="h-4 w-4" />{t("addRoom")}</button>}</div>
      {editing === "room:new" && <RoomForm initial={roomDraft(null)} picker={picker} used={usedBy()} busy={busy} t={t} onCancel={() => setEditing(null)} onSave={async draft => done(await onSave("rooms", roomInput(draft)))} />}
      {data.rooms.length === 0 && editing !== "room:new" && <p className={styles.empty}>{t("noRooms")}</p>}
      <div className={styles.list}>
        {data.rooms.map(room => editing === `room:${room.id}`
          ? <RoomForm key={room.id} initial={roomDraft(room)} picker={picker} used={usedBy(room.id)} busy={busy} t={t} onCancel={() => setEditing(null)} onSave={async draft => done(await onSave("rooms", roomInput(draft), room.id))} />
          : <ItemCard key={room.id} title={room.name} lines={[room.beds === 1 ? t("bedsOne") : t("bedsCount", { count: room.beds }), meterList(room.meterIds)]} busy={busy || editing !== null} t={t}
            onEdit={() => setEditing(`room:${room.id}`)} onRemove={() => setRemoving({ kind: "rooms", id: room.id, name: room.name })} />)}
      </div>
    </div>
    <div className={styles.block}>
      <div className={styles.blockHeader}><div><h4>{t("areasTitle")}</h4><p>{t("areasIntro")}</p></div>
        {editing === null && data.rooms.length > 0 && <button type="button" className={styles.secondary} onClick={() => setEditing("area:new")}><EnergyIcon name="plus" className="h-4 w-4" />{t("addArea")}</button>}</div>
      {editing === "area:new" && <AreaForm initial={areaDraft(null)} rooms={data.rooms} picker={picker} used={usedBy()} busy={busy} t={t} onCancel={() => setEditing(null)} onSave={async draft => done(await onSave("common-areas", areaInput(draft)))} />}
      {data.commonAreas.length === 0 && editing !== "area:new" && <p className={styles.quiet}>{t("noAreas")}</p>}
      <div className={styles.list}>
        {data.commonAreas.map((area: EnergyBillingCommonAreaDto) => editing === `area:${area.id}`
          ? <AreaForm key={area.id} initial={areaDraft(area)} rooms={data.rooms} picker={picker} used={usedBy(area.id)} busy={busy} t={t} onCancel={() => setEditing(null)} onSave={async draft => done(await onSave("common-areas", areaInput(draft), area.id))} />
          : <ItemCard key={area.id} title={area.name} lines={[t("servesRooms", { rooms: area.roomIds.map(id => roomNames.get(id) ?? id).join(", ") }), area.split === "per_room" ? t("splitPerRoom") : t("splitPerBed"), meterList(area.meterIds)]}
            busy={busy || editing !== null} t={t} onEdit={() => setEditing(`area:${area.id}`)} onRemove={() => setRemoving({ kind: "common-areas", id: area.id, name: area.name })} />)}
      </div>
    </div>
    {removing && <ConfirmDialog title={t("removeTitle", { name: removing.name })} body={removing.kind === "rooms" ? t("removeRoomBody") : t("removeAreaBody")} confirmLabel={t("remove")} cancelLabel={t("cancel")} destructive busy={busy}
      onCancel={() => setRemoving(null)} onConfirm={() => void onRemove(removing.kind, removing.id).then(() => setRemoving(null))} />}
  </>;
}

function ItemCard({ title, lines, busy, onEdit, onRemove, t }: { title: string; lines: string[]; busy: boolean; onEdit: () => void; onRemove: () => void; t: T }) {
  return <article className={styles.card} aria-label={title}>
    <div className={styles.cardHeader}>
      <div><h5>{title}</h5>{lines.filter(Boolean).map((line, index) => <p key={index}>{line}</p>)}</div>
      <div className={styles.cardActions}>
        <button type="button" className={styles.ghost} disabled={busy} aria-label={t("editNamed", { name: title })} onClick={onEdit}>{t("edit")}</button>
        <button type="button" className={styles.ghost} disabled={busy} aria-label={t("removeNamed", { name: title })} onClick={onRemove}>{t("remove")}</button>
      </div>
    </div>
  </article>;
}

function RoomForm({ initial, picker, used, busy, onCancel, onSave, t }: { initial: RoomDraft; picker: Picker; used: Map<string, string>; busy: boolean; onCancel: () => void; onSave: (draft: RoomDraft) => Promise<void>; t: T }) {
  const [draft, setDraft] = useState(initial);
  const [tried, setTried] = useState(false);
  const problems = roomProblems(draft);
  const shown = tried ? problems : [];
  const submit = async (event: FormEvent) => { event.preventDefault(); setTried(true); if (!problems.length) await onSave(draft); };
  return <form className={styles.form} onSubmit={event => void submit(event)} aria-label={t("addRoom")} noValidate>
    <div className={styles.grid}>
      <Field label={t("roomName")} problem={shown.includes("name") ? t("problemRoomName") : null}><input autoFocus maxLength={80} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
      <Field label={t("beds")} problem={shown.includes("beds") ? t("problemBeds") : null}><input inputMode="numeric" value={draft.beds} onChange={event => setDraft({ ...draft, beds: event.target.value })} /></Field>
    </div>
    <fieldset className={styles.fieldset}><legend>{t("meters")}</legend>
      <MeterChoices picker={picker} chosen={draft.meterIds} used={used} t={t} onToggle={(id, on) => setDraft(current => ({ ...current, meterIds: on ? [...current.meterIds, id] : current.meterIds.filter(other => other !== id) }))} />
      {shown.includes("meters") && <small role="alert" className={styles.bad}>{t("problemMeters")}</small>}
    </fieldset>
    <div className={styles.actions}><button type="button" className={styles.secondary} onClick={onCancel}>{t("cancel")}</button><button type="submit" className={styles.primary} disabled={busy}>{t("save")}</button></div>
  </form>;
}

function AreaForm({ initial, rooms, picker, used, busy, onCancel, onSave, t }: {
  initial: AreaDraft; rooms: EnergyBillingRoomDto[]; picker: Picker; used: Map<string, string>; busy: boolean; onCancel: () => void; onSave: (draft: AreaDraft) => Promise<void>; t: T;
}) {
  const [draft, setDraft] = useState(initial);
  const [tried, setTried] = useState(false);
  const problems = areaProblems(draft);
  const shown = tried ? problems : [];
  const submit = async (event: FormEvent) => { event.preventDefault(); setTried(true); if (!problems.length) await onSave(draft); };
  return <form className={styles.form} onSubmit={event => void submit(event)} aria-label={t("addArea")} noValidate>
    <Field label={t("areaName")} problem={shown.includes("name") ? t("problemAreaName") : null}><input autoFocus maxLength={80} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
    <fieldset className={styles.fieldset}><legend>{t("roomsServed")}</legend>
      <div className={styles.choices}>{rooms.map(room => <label key={room.id} className={styles.choice}>
        <input type="checkbox" checked={draft.roomIds.includes(room.id)} onChange={event => setDraft(current => ({ ...current, roomIds: event.target.checked ? [...current.roomIds, room.id] : current.roomIds.filter(id => id !== room.id) }))} />
        <span>{room.name}</span></label>)}</div>
      {shown.includes("rooms") && <small role="alert" className={styles.bad}>{t("problemRooms")}</small>}
    </fieldset>
    <fieldset className={styles.fieldset}><legend>{t("split")}</legend>
      <label className={styles.choice}><input type="radio" name="split" checked={draft.split === "per_bed"} onChange={() => setDraft({ ...draft, split: "per_bed" })} />{t("splitPerBed")}</label>
      <label className={styles.choice}><input type="radio" name="split" checked={draft.split === "per_room"} onChange={() => setDraft({ ...draft, split: "per_room" })} />{t("splitPerRoom")}</label>
    </fieldset>
    <fieldset className={styles.fieldset}><legend>{t("meters")}</legend>
      <MeterChoices picker={picker} chosen={draft.meterIds} used={used} t={t} onToggle={(id, on) => setDraft(current => ({ ...current, meterIds: on ? [...current.meterIds, id] : current.meterIds.filter(other => other !== id) }))} />
      {shown.includes("meters") && <small role="alert" className={styles.bad}>{t("problemMeters")}</small>}
    </fieldset>
    <div className={styles.actions}><button type="button" className={styles.secondary} onClick={onCancel}>{t("cancel")}</button><button type="submit" className={styles.primary} disabled={busy}>{t("save")}</button></div>
  </form>;
}

function TenantsSection({ data, busy, onSave, onRemove, t }: {
  data: EnergyBillingOverviewDto; busy: boolean; t: T;
  onSave: (input: ReturnType<typeof tenantInput>, id?: string) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
}) {
  const { locale } = useEnergyIqLocale();
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<EnergyBillingTenantDto | null>(null);
  const roomNames = new Map(data.rooms.map(room => [room.id, room.name]));
  const currency = data.settings?.currency ?? data.defaults.currency;
  const done = (saved: boolean) => { if (saved) setEditing(null); };
  const when = (tenant: EnergyBillingTenantDto) => tenant.moveOut
    ? t("livesBetween", { from: dateWithDayYear(tenant.moveIn, locale), to: dateWithDayYear(tenant.moveOut, locale) })
    : t("livesFrom", { date: dateWithDayYear(tenant.moveIn, locale) });
  return <div className={styles.block}>
    <div className={styles.blockHeader}><div><h4>{t("tenantsTitle")}</h4><p>{t("tenantsIntro")}</p></div>
      {editing === null && (data.rooms.length > 0
        ? <button type="button" className={styles.primary} onClick={() => setEditing("new")}><EnergyIcon name="plus" className="h-4 w-4" />{t("addTenant")}</button>
        : <p className={styles.quiet}>{t("needRoomFirst")}</p>)}</div>
    {editing === "new" && <TenantForm initial={tenantDraft(null, data.rooms, data.today)} rooms={data.rooms} busy={busy} t={t} onCancel={() => setEditing(null)} onSave={async draft => done(await onSave(tenantInput(draft)))} />}
    {data.tenants.length === 0 && editing !== "new" && <p className={styles.empty}>{t("noTenants")}</p>}
    <div className={styles.list}>
      {data.tenants.map(tenant => editing === tenant.id
        ? <TenantForm key={tenant.id} initial={tenantDraft(tenant, data.rooms, data.today)} rooms={data.rooms} busy={busy} t={t} onCancel={() => setEditing(null)} onSave={async draft => done(await onSave(tenantInput(draft), tenant.id))} />
        : <ItemCard key={tenant.id} title={tenant.name} busy={busy || editing !== null} t={t} onEdit={() => setEditing(tenant.id)} onRemove={() => setRemoving(tenant)}
          lines={[
            `${roomNames.get(tenant.roomId) ?? ""} · ${tenant.beds === 1 ? t("bedsOne") : t("bedsCount", { count: tenant.beds })}`,
            `${when(tenant)}${tenant.moveOut && tenant.moveOut < data.today ? ` · ${t("moved")}` : ""}`,
            [tenant.allowanceKwhPerMonth ? t("freeKwh", { kwh: tenant.allowanceKwhPerMonth }) : "", tenant.pricePerKwh !== undefined ? t("ownRate", { price: `${currency} ${tenant.pricePerKwh}` }) : ""].filter(Boolean).join(" · "),
            [tenant.email, tenant.phone].filter(Boolean).join(" · "),
          ]} />)}
    </div>
    {removing && <ConfirmDialog title={t("removeTitle", { name: removing.name })} body={t("removeTenantBody")} confirmLabel={t("remove")} cancelLabel={t("cancel")} destructive busy={busy}
      onCancel={() => setRemoving(null)} onConfirm={() => void onRemove(removing.id).then(() => setRemoving(null))} />}
  </div>;
}

function TenantForm({ initial, rooms, busy, onCancel, onSave, t }: { initial: TenantDraft; rooms: EnergyBillingRoomDto[]; busy: boolean; onCancel: () => void; onSave: (draft: TenantDraft) => Promise<void>; t: T }) {
  const [draft, setDraft] = useState(initial);
  const [tried, setTried] = useState(false);
  const problems = tenantProblems(draft, rooms);
  const shown = tried ? problems : [];
  const set = (patch: Partial<TenantDraft>) => setDraft(current => ({ ...current, ...patch }));
  const room = rooms.find(candidate => candidate.id === draft.roomId);
  const submit = async (event: FormEvent) => { event.preventDefault(); setTried(true); if (!problems.length) await onSave(draft); };
  return <form className={styles.form} onSubmit={event => void submit(event)} aria-label={t("addTenant")} noValidate>
    <div className={styles.grid}>
      <Field label={t("tenantName")} problem={shown.includes("name") ? t("problemTenantName") : null}><input autoFocus maxLength={120} value={draft.name} onChange={event => set({ name: event.target.value })} /></Field>
      <Field label={t("room")} problem={shown.includes("room") ? t("problemRoom") : null}>
        <select value={draft.roomId} onChange={event => set({ roomId: event.target.value })}>{rooms.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}</select>
      </Field>
      {room && room.beds > 1 && <Field label={t("bedsRented")} problem={shown.includes("beds") ? t("problemBeds") : null}>
        <input inputMode="numeric" value={draft.beds} onChange={event => set({ beds: event.target.value })} />
      </Field>}
      <Field label={t("moveIn")} problem={shown.includes("moveIn") ? t("problemMoveIn") : null}><input type="date" value={draft.moveIn} onChange={event => set({ moveIn: event.target.value })} /></Field>
      <Field label={t("moveOut")} problem={shown.includes("moveOut") ? t("problemMoveOut") : null}><input type="date" value={draft.moveOut} onChange={event => set({ moveOut: event.target.value })} /></Field>
      <Field label={t("email")} problem={shown.includes("email") ? t("problemEmail") : null}><input type="email" maxLength={200} value={draft.email} onChange={event => set({ email: event.target.value })} /></Field>
      <Field label={t("phone")}><input maxLength={40} value={draft.phone} onChange={event => set({ phone: event.target.value })} /></Field>
      <Field label={t("allowance")} hint={t("allowanceHint")}><input inputMode="decimal" value={draft.allowance} onChange={event => set({ allowance: event.target.value })} /></Field>
      <Field label={t("ownPrice")} hint={t("ownPriceHint")} problem={shown.includes("price") ? t("problemPrice") : null}><input inputMode="decimal" value={draft.price} onChange={event => set({ price: event.target.value })} /></Field>
    </div>
    <Field label={t("note")}><input maxLength={500} value={draft.note} onChange={event => set({ note: event.target.value })} /></Field>
    <div className={styles.actions}><button type="button" className={styles.secondary} onClick={onCancel}>{t("cancel")}</button><button type="submit" className={styles.primary} disabled={busy}>{t("save")}</button></div>
  </form>;
}

type InvoiceConfirm =
  | { kind: "issue" }
  | { kind: "void"; invoice: EnergyBillingInvoiceDto; name: string }
  | { kind: "emailOne"; invoice: EnergyBillingInvoiceDto; name: string; email: string }
  | { kind: "emailAll" }
  | { kind: "removePayment"; invoice: EnergyBillingInvoiceDto; payment: EnergyBillingPaymentDto };

function InvoicesSection({ projectId, data, picker, busy, run, t }: { projectId: string; data: EnergyBillingOverviewDto; picker: Picker; busy: boolean; run: Run; t: T }) {
  const { locale } = useEnergyIqLocale();
  const choices = useMemo(() => billingMonthChoices(data.today, data.months.map(month => month.key)), [data.today, data.months]);
  const [month, setMonth] = useState(choices.preferred);
  const [view, setView] = useState<EnergyBillingMonthDto | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<InvoiceConfirm | null>(null);
  const [paying, setPaying] = useState<string | null>(null);
  const names = useMemo(() => meterNames(picker), [picker]);
  useEffect(() => {
    let live = true;
    setView(null);
    setFailed(null);
    setPaying(null);
    configApi.getEnergyBillingMonth(projectId, month)
      .then(next => { if (live) setView(next); })
      .catch(reason => { if (live) setFailed(friendlyErrorMessage(reason, { fallback: t("monthFailed") })); });
    return () => { live = false; };
  }, [projectId, month, t]);
  const monthLabel = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString(locale === "zh-Hans" ? "zh-CN" : locale === "ms" ? "ms-MY" : "en-SG", { month: "long", year: "numeric", timeZone: "UTC" });
  const amount = (value: number) => money(view?.currency ?? "", value);
  const kwh = (value: number) => value.toLocaleString("en-SG", { maximumFractionDigits: 2 });
  const day = (date: string) => dateWithDayYear(date, locale);
  const download = async (target: { invoiceId: string } | { month: string; drafts?: boolean }) => {
    const file = await run(() => configApi.downloadEnergyBillingPdf(projectId, target));
    if (!file) return;
    const url = URL.createObjectURL(file.blob);
    const link = window.document.createElement("a");
    link.href = url;
    link.download = file.filename;
    link.click();
    URL.revokeObjectURL(url);
  };
  const withInvoices = (invoices: EnergyBillingInvoiceDto[]) => setView(current => current ? { ...current, invoices } : current);
  const prepare = async () => { const next = await run(() => configApi.prepareEnergyBillingMonth(projectId, month), t("prepared")); if (next) setView(next); };
  const issue = async () => {
    const next = await run(() => configApi.issueEnergyBillingInvoices(projectId, month), result => [t("issued"), result.email ? emailNotice(result.email, t) : ""].filter(Boolean).join(" "));
    if (next) withInvoices(next.invoices);
    setConfirm(null);
  };
  const voidInvoice = async (invoice: EnergyBillingInvoiceDto) => { const next = await run(() => configApi.voidEnergyBillingInvoice(projectId, invoice.id), t("voided")); if (next) withInvoices(next.invoices); setConfirm(null); };
  const email = async (target: { invoiceId: string } | { month: string }) => {
    const next = await run(() => configApi.emailEnergyBillingInvoices(projectId, target), result => emailNotice(result.email, t));
    if (next) withInvoices(next.invoices);
    setConfirm(null);
  };
  const recordPayment = async (invoice: EnergyBillingInvoiceDto, draft: PaymentDraft) => {
    const next = await run(() => configApi.recordEnergyBillingPayment(projectId, invoice.id, paymentInput(draft)), t("paymentRecorded"));
    if (next) withInvoices(next.invoices);
    return Boolean(next);
  };
  const removePayment = async (invoice: EnergyBillingInvoiceDto, payment: EnergyBillingPaymentDto) => {
    const next = await run(() => configApi.deleteEnergyBillingPayment(projectId, invoice.id, payment.id), t("paymentRemoved"));
    if (next) withInvoices(next.invoices);
    setConfirm(null);
  };

  const drafts = view?.invoices.filter(invoice => invoice.status === "draft") ?? [];
  const issued = view?.invoices.filter(invoice => invoice.status === "issued") ?? [];
  const rows = view ? billingMonthRows(view.calculation.bills, view.invoices) : [];
  // Drafts the server will issue: their last day is over. Any draft that no longer matches the readings blocks issuing.
  const ready = drafts.filter(invoice => draftPeriodOver(invoice, data.today));
  const changed = new Set(view ? drafts.filter(invoice => draftOutOfDate(invoice, view.calculation.bills)).map(invoice => invoice.id) : []);
  const readyChanged = ready.some(invoice => changed.has(invoice.id));
  const issues = view?.calculation.readingIssues ?? [];
  const totals = monthPaymentTotals(issued);
  const canEmail = data.emailMode !== "off";
  const tenantName = (invoice: EnergyBillingInvoiceDto) => invoice.details.tenant?.name ?? view?.calculation.bills.find(bill => bill.tenantId === invoice.tenantId)?.tenantName ?? "";
  const payingInvoice = paying ? issued.find(invoice => invoice.id === paying) : undefined;
  const emailState = (invoice: EnergyBillingInvoiceDto) => {
    if (!invoice.email) return null;
    const date = day(localDay(invoice.email.sentAt));
    if (invoice.email.status === "failed") return <small className={styles.bad}>{t("emailFailedOn", { date })}</small>;
    return <small className={styles.hint}>{invoice.email.mode === "test" ? t("emailSavedOn", { date }) : t("emailedOn", { date })}</small>;
  };
  const paymentState = (invoice: EnergyBillingInvoiceDto | undefined) => {
    const payment = invoice?.status === "issued" ? invoice.payment : undefined;
    if (!payment) return null;
    const label = payment.status === "paid" ? t("payPaid") : payment.status === "part_paid" ? t("payPartPaid", { amount: amount(payment.outstanding) }) : t("payUnpaid");
    return <span className={styles.payState}>
      <span className={payment.status === "paid" ? styles.paid : payment.status === "part_paid" ? styles.partPaid : styles.unpaid}>{label}</span>
      {payment.overdue && <small className={styles.overdue}>{t("payOverdue")}</small>}
    </span>;
  };
  const emailAllBody = () => {
    const again = issued.filter(invoice => (invoice.email?.sentCount ?? 0) > 0).length;
    const missing = issued.filter(invoice => !invoiceEmailAddress(invoice, data.tenants)).map(tenantName);
    return [t("emailAllBody"), again ? t("emailAllAgain", { count: again }) : "", missing.length ? t("emailAllNoAddress", { names: missing.join(", ") }) : ""].filter(Boolean).join(" ");
  };
  return <div className={styles.block}>
    <div className={styles.blockHeader}>
      <div><h4>{t("invoicesTitle")}</h4></div>
      <label className={styles.monthPicker}><span>{t("month")}</span>
        <select value={month} onChange={event => setMonth(event.target.value)}>{choices.months.map(key => <option key={key} value={key}>{monthLabel(key)}</option>)}</select>
      </label>
    </div>
    {!view && !failed && <p role="status" className={styles.quiet}>{t("monthLoading", { month: monthLabel(month) })}</p>}
    {failed && <p role="alert" className={styles.error}>{failed}</p>}
    {view && <>
      <p className={styles.quiet}>{t("totalMetered", { kwh: kwh(view.calculation.totalMeteredKwh) })} · {t("totalBilled", { kwh: kwh(view.calculation.totalBilledKwh) })}</p>
      {view.openDays > 0 && <p className={styles.note}>{t("openDays", { count: view.openDays })}</p>}
      {issues.length > 0 && <div className={styles.warning} role="note"><strong>{t("issuesTitle")}</strong><ul>
        {issues.map(issue => <li key={issue.meterId}>{[
          issue.missingDays.length ? t("issueMissing", { meter: names.get(issue.meterId) ?? issue.meterId, places: issue.places.join(", "), count: issue.missingDays.length }) : "",
          issue.estimatedDays.length ? t("issueEstimated", { meter: names.get(issue.meterId) ?? issue.meterId, places: issue.places.join(", "), count: issue.estimatedDays.length }) : "",
        ].filter(Boolean).join(" · ")}</li>)}
      </ul></div>}
      {view.calculation.unbilled.length > 0 && <p className={styles.quiet}><strong>{t("unbilledTitle")}: </strong>{t("unbilledBody", { items: view.calculation.unbilled.map(item => `${item.name} ${kwh(item.kwh)} kWh`).join(", ") })}</p>}
      {issued.length > 0 && <p className={styles.summary}>
        {t("monthSummary", { issued: amount(totals.issued), paid: amount(totals.paid), outstanding: amount(totals.outstanding) })}
        {totals.overdue > 0 && <small className={styles.overdue}>{t("monthOverdue", { amount: amount(totals.overdue) })}</small>}
      </p>}
      {changed.size > 0 && <div className={styles.warning} role="alert">{t("draftsChanged")}</div>}
      {rows.length === 0 ? <p className={styles.empty}>{t("noBills")}</p> : <div className={styles.tableWrap}><table className={styles.table}>
        <thead><tr><th>{t("colTenant")}</th><th>{t("colDays")}</th><th>{t("colKwh")}</th><th>{t("colAmount")}</th><th>{t("colInvoice")}</th><th>{t("colPayment")}</th><th><span className="sr-only">{t("colInvoice")}</span></th></tr></thead>
        <tbody>{rows.map(({ tenantId, bill, invoice }) => {
          // A saved invoice shows its own figures: they are what Issue sends, and what an issued invoice says.
          const shown = invoice?.details.bill ?? bill;
          if (!shown) return null;
          const name = invoice?.details.tenant?.name ?? shown.tenantName;
          const address = invoice ? invoiceEmailAddress(invoice, data.tenants) : undefined;
          const isIssued = invoice?.status === "issued";
          const isDraft = invoice?.status === "draft";
          return <tr key={invoice?.id ?? tenantId}>
            <td><strong>{name}</strong>{shown.finalBill && <small className={styles.tag}>{t("final")}</small>}
              {!bill && <small className={styles.hint}>{t("noLongerBilled")}</small>}</td>
            <td>{shown.days}</td>
            <td>{kwh(shown.chargeableKwh.peak + shown.chargeableKwh.offPeak)}</td>
            <td>{amount(invoice ? invoice.amount : shown.amount)}</td>
            <td><span className={styles.cellStack}>{invoice ? (isIssued ? t("statusIssued", { number: invoice.number ?? "" }) : t("statusDraft")) : <span className={styles.quiet}>{t("notPrepared")}</span>}
              {invoice && isDraft && changed.has(invoice.id) && <small className={styles.bad}>{t("draftChanged")}</small>}
              {invoice && isDraft && !draftPeriodOver(invoice, data.today) && <small className={styles.hint}>{t("issueFrom", { date: day(draftIssueDay(invoice)) })}</small>}
              {invoice && isIssued && emailState(invoice)}</span></td>
            <td>{paymentState(invoice)}</td>
            <td>{invoice && <div className={styles.rowActions}>
              <button type="button" className={styles.ghost} disabled={busy} aria-label={t("downloadNamed", { name })} onClick={() => void download({ invoiceId: invoice.id })}>{t("downloadOne")}</button>
              {isIssued && canEmail && address && <button type="button" className={styles.ghost} disabled={busy} aria-label={t("emailNamed", { name })}
                onClick={() => setConfirm({ kind: "emailOne", invoice, name, email: address })}>{t("emailOne")}</button>}
              {isIssued && <button type="button" className={styles.ghost} disabled={busy} aria-pressed={paying === invoice.id} aria-label={t("recordPaymentNamed", { name })}
                onClick={() => setPaying(paying === invoice.id ? null : invoice.id)}>{invoice.payment?.status === "paid" ? t("viewPayments") : t("recordPayment")}</button>}
              <button type="button" className={styles.ghost} disabled={busy} aria-label={t("voidNamed", { name })} onClick={() => setConfirm({ kind: "void", invoice, name })}>{t("void")}</button>
            </div>}</td>
          </tr>;
        })}</tbody>
      </table></div>}
      {drafts.length > ready.length && <p className={styles.note}>{t("issueLaterNote")}</p>}
      {payingInvoice && <PaymentsPanel key={`${payingInvoice.id}:${payingInvoice.payment?.payments.length ?? 0}`} invoice={payingInvoice} name={tenantName(payingInvoice)} today={data.today} busy={busy} t={t}
        onClose={() => setPaying(null)} onRecord={draft => recordPayment(payingInvoice, draft)} onRemove={payment => setConfirm({ kind: "removePayment", invoice: payingInvoice, payment })} />}
      {issued.length > 0 && data.emailMode !== "smtp" && <p className={styles.note}>{data.emailMode === "test" ? t("emailTestMode") : t("emailOff")}</p>}
      <div className={styles.actions}>
        {drafts.length > 0 && <button type="button" className={styles.secondary} disabled={busy} onClick={() => void download({ month, drafts: true })}>{t("downloadDrafts")}</button>}
        {issued.length > 0 && <button type="button" className={styles.secondary} disabled={busy} onClick={() => void download({ month })}>{t("downloadAll")}</button>}
        {issued.length > 0 && canEmail && <button type="button" className={styles.secondary} disabled={busy} onClick={() => setConfirm({ kind: "emailAll" })}>{t("emailAll")}</button>}
        {(view.calculation.bills.length > 0 || drafts.length > 0) && <button type="button" className={styles.secondary} disabled={busy} onClick={() => void prepare()}>{view.invoices.length ? t("prepareAgain") : t("prepare")}</button>}
        {ready.length > 0 && <button type="button" className={styles.primary} disabled={busy || readyChanged} onClick={() => setConfirm({ kind: "issue" })}>{ready.length === 1 ? t("issueOne") : t("issueAll", { count: ready.length })}</button>}
      </div>
    </>}
    {confirm?.kind === "issue" && <ConfirmDialog title={t("issueTitle", { count: ready.length })} body={`${t("issueBody")}${issues.length ? ` ${t("issueBodyIssues")}` : ""}`}
      confirmLabel={ready.length === 1 ? t("issueOne") : t("issueAll", { count: ready.length })} cancelLabel={t("cancel")} busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void issue()} />}
    {confirm?.kind === "void" && <ConfirmDialog
      title={confirm.invoice.status === "issued" ? t("voidTitle", { number: confirm.invoice.number ?? "" }) : t("discardTitle")}
      body={confirm.invoice.status === "issued" ? t("voidBody") : t("discardBody")}
      confirmLabel={t("void")} cancelLabel={t("cancel")} destructive busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void voidInvoice(confirm.invoice)} />}
    {confirm?.kind === "emailOne" && <ConfirmDialog title={t("emailOneTitle", { number: confirm.invoice.number ?? "", email: confirm.email })}
      body={[t("emailOneBody", { name: confirm.name }), confirm.invoice.email?.sentCount ? t("emailOneAgain", { date: day(localDay(confirm.invoice.email.sentAt)) }) : ""].filter(Boolean).join(" ")}
      confirmLabel={t("emailOne")} cancelLabel={t("cancel")} busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void email({ invoiceId: confirm.invoice.id })} />}
    {confirm?.kind === "emailAll" && <ConfirmDialog title={t("emailAllTitle", { count: issued.length })} body={emailAllBody()}
      confirmLabel={t("emailAll")} cancelLabel={t("cancel")} busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void email({ month })} />}
    {confirm?.kind === "removePayment" && <ConfirmDialog title={t("removePaymentTitle")} body={t("removePaymentBody")}
      confirmLabel={t("remove")} cancelLabel={t("cancel")} destructive busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void removePayment(confirm.invoice, confirm.payment)} />}
  </div>;
}

/** The payments recorded on one issued invoice, each removable, and a small form to record another while something is owed. */
function PaymentsPanel({ invoice, name, today, busy, onClose, onRecord, onRemove, t }: {
  invoice: EnergyBillingInvoiceDto; name: string; today: string; busy: boolean; t: T;
  onClose: () => void; onRecord: (draft: PaymentDraft) => Promise<boolean>; onRemove: (payment: EnergyBillingPaymentDto) => void;
}) {
  const { locale } = useEnergyIqLocale();
  const payment = invoice.payment;
  const outstanding = payment?.outstanding ?? invoice.amount;
  const [draft, setDraft] = useState(() => paymentDraft(outstanding, today));
  const [tried, setTried] = useState(false);
  const problems = paymentProblems(draft, outstanding, today);
  const shown = tried ? problems : [];
  const set = (patch: Partial<PaymentDraft>) => setDraft(current => ({ ...current, ...patch }));
  const amount = (value: number) => money(invoice.currency, value);
  const submit = async (event: FormEvent) => { event.preventDefault(); setTried(true); if (!problems.length) await onRecord(draft); };
  return <section className={styles.payments} aria-label={t("paymentsTitle", { number: invoice.number ?? "", name })}>
    <div className={styles.cardHeader}>
      <div><h5>{t("paymentsTitle", { number: invoice.number ?? "", name })}</h5>
        <p>{outstanding > 0 ? t("paymentsOwed", { amount: amount(outstanding), total: amount(invoice.amount) }) : t("paymentsPaidInFull")}</p></div>
      <button type="button" className={styles.ghost} onClick={onClose}>{t("close")}</button>
    </div>
    {payment && payment.payments.length > 0 ? <ul className={styles.paymentList}>
      {payment.payments.map(item => {
        const date = dateWithDayYear(item.paidOn, locale);
        return <li key={item.id}>
          <span><strong>{t("paymentLine", { amount: amount(item.amount), date })}</strong>{[item.method, item.note].filter(Boolean).map((line, index) => <small key={index} className={styles.hint}>{line}</small>)}</span>
          <button type="button" className={styles.ghost} disabled={busy} aria-label={t("removePaymentNamed", { amount: amount(item.amount), date })} onClick={() => onRemove(item)}>{t("remove")}</button>
        </li>;
      })}
    </ul> : <p className={styles.quiet}>{t("noPayments")}</p>}
    {outstanding > 0 && <form className={styles.form} onSubmit={event => void submit(event)} aria-label={t("recordPayment")} noValidate>
      <div className={styles.grid}>
        <Field label={t("payAmount")} problem={shown.includes("amount") ? t("problemPayAmount") : shown.includes("tooMuch") ? t("problemPayTooMuch", { amount: amount(outstanding) }) : null}>
          <input inputMode="decimal" value={draft.amount} onChange={event => set({ amount: event.target.value })} aria-invalid={shown.includes("amount") || shown.includes("tooMuch")} />
        </Field>
        <Field label={t("payDate")} problem={shown.includes("date") ? t("problemPayDate") : null}>
          <input type="date" max={today} value={draft.paidOn} onChange={event => set({ paidOn: event.target.value })} aria-invalid={shown.includes("date")} />
        </Field>
        <Field label={t("payMethod")}>
          <input maxLength={120} value={draft.method} placeholder={t("payMethodPlaceholder")} onChange={event => set({ method: event.target.value })} />
        </Field>
      </div>
      <Field label={t("payNote")}><input maxLength={500} value={draft.note} onChange={event => set({ note: event.target.value })} /></Field>
      <div className={styles.actions}><button type="submit" className={styles.primary} disabled={busy}>{t("savePayment")}</button></div>
    </form>}
  </section>;
}

/** Billing → Outstanding: everything still owed on issued invoices, in total and by tenant, fresh each time it opens. */
function OutstandingSection({ projectId, data, onChange, t }: { projectId: string; data: EnergyBillingOverviewDto; onChange: (next: EnergyBillingOverviewDto) => void; t: T }) {
  const { locale } = useEnergyIqLocale();
  useEffect(() => {
    let live = true;
    configApi.getEnergyBilling(projectId).then(next => { if (live) onChange(next); }).catch(() => undefined);
    return () => { live = false; };
  }, [projectId, onChange]);
  const { totals, tenants } = data.outstanding;
  return <div className={styles.block}>
    <div className={styles.blockHeader}><div><h4>{t("outstandingTitle")}</h4><p>{t("outstandingIntro")}</p></div></div>
    {totals.length === 0 ? <p className={styles.empty}>{t("outstandingNone")}</p> : <>
      {totals.map(total => <p key={total.currency} className={styles.summary}>
        <strong>{total.invoices === 1 ? t("outstandingTotalOne", { amount: money(total.currency, total.outstanding) }) : t("outstandingTotal", { amount: money(total.currency, total.outstanding), count: total.invoices })}</strong>
        {total.overdue > 0 && <small className={styles.overdue}>{t("outstandingOverdue", { amount: money(total.currency, total.overdue) })}</small>}
      </p>)}
      <div className={styles.tableWrap}><table className={styles.table}>
        <thead><tr><th>{t("colTenant")}</th><th>{t("colInvoices")}</th><th>{t("colOwed")}</th><th>{t("colOverdue")}</th><th>{t("colOldestDue")}</th></tr></thead>
        <tbody>{tenants.map(tenant => <tr key={`${tenant.tenantId}:${tenant.currency}`}>
          <td><span className={styles.cellStack}><strong>{tenant.name}</strong>{tenant.roomName && <small className={styles.hint}>{tenant.roomName}</small>}</span></td>
          <td>{tenant.invoices}</td>
          <td>{money(tenant.currency, tenant.outstanding)}</td>
          <td>{tenant.overdue > 0 ? <span className={styles.overdueText}>{money(tenant.currency, tenant.overdue)}</span> : "–"}</td>
          <td>{tenant.oldestDueDate ? dateWithDayYear(tenant.oldestDueDate, locale) : ""}</td>
        </tr>)}</tbody>
      </table></div>
    </>}
  </div>;
}
