"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";

import { configApi, type EnergyBudgetStatusDto, type EnergyProjectTargetsDto, type EnergyProjectTargetsInputDto } from "../../../lib/config-api";
import { useEnergyIqLocale, useMessages } from "./energyiq-locale";
import { intlLocale } from "./energyiq-messages";
import { friendlyErrorMessage } from "./friendly-error";
import { EnergyIcon, type EnergyIconName } from "./icons";
import { getMeterAlertSettings, updateMeterAlertSettings, type MeterAlertSettingsDto, type VoltageAlertSettings } from "./meter-alerts-model";
import { withCurrency } from "./money";
import { siteTargetsMessages } from "./site-targets-messages";
import styles from "./site-targets.module.css";
import { TelegramAlertsCard } from "./telegram-alerts-card";

const THRESHOLDS = [20, 30, 50, 100];
const WARN_LEVELS = [80, 90, 95];
const EMAIL_PATTERN = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/u;

/** A site's monthly budget, carbon factor and overnight check, with where the budget stands this month. */
export function SiteTargets({ projectId }: { projectId: string }) {
  const t = useMessages(siteTargetsMessages);
  const [targets, setTargets] = useState<EnergyProjectTargetsDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setTargets(await configApi.getEnergyProjectTargets(projectId, { status: true }));
    } catch (reason) {
      setError(friendlyErrorMessage(reason, { fallback: t("loadFailed") }));
    }
  }, [projectId, t]);
  useEffect(() => { setTargets(null); void load(); }, [load]);

  const save = async (body: EnergyProjectTargetsInputDto): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await configApi.updateEnergyProjectTargets(projectId, body);
      setTargets(current => ({ ...saved, ...(current?.status ? { status: current.status } : {}) }));
      setNotice(t("saved"));
      // Budget status depends on the new figures; refresh it quietly.
      void configApi.getEnergyProjectTargets(projectId, { status: true }).then(setTargets).catch(() => undefined);
      return true;
    } catch (reason) {
      setError(friendlyErrorMessage(reason, { fallback: t("saveFailed") }));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!targets) return <section className={styles.panel}>{error ? <p role="alert" className={styles.error}>{error}</p> : <p role="status" className={styles.loading}>{t("loading")}</p>}</section>;
  return <SiteTargetsView targets={targets} busy={busy} error={error} notice={notice} onSave={save} />;
}

export function SiteTargetsView({ targets, busy, error, notice, onSave }: {
  targets: EnergyProjectTargetsDto;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onSave: (body: EnergyProjectTargetsInputDto) => Promise<boolean>;
}) {
  const t = useMessages(siteTargetsMessages);
  return (
    <section className={styles.panel} aria-label={t("title")}>
      <header className={styles.header}>
        <div>
          <h3>{t("title")}</h3>
          <p>{t("intro")}</p>
        </div>
        {!targets.canEdit && <span className={styles.readOnly}><EnergyIcon name="info" className="h-4 w-4" />{t("readOnly")}</span>}
      </header>
      {error && <p role="alert" className={styles.error}><EnergyIcon name="alert" className="h-4 w-4" />{error}</p>}
      {notice && <p role="status" className={styles.notice}><EnergyIcon name="check" className="h-4 w-4" />{notice}</p>}
      <div className={styles.layout}>
        <BudgetCard targets={targets} busy={busy} onSave={onSave} />
        <div className={styles.side}>
          <CarbonCard targets={targets} busy={busy} onSave={onSave} />
          <OvernightCard targets={targets} busy={busy} onSave={onSave} />
        </div>
      </div>
      <div className={styles.lower}>
        <PeakCard targets={targets} busy={busy} onSave={onSave} />
        <AlertsCard targets={targets} busy={busy} onSave={onSave} />
        <PatternCard projectId={targets.projectId} />
        <VoltageCard key={targets.projectId} projectId={targets.projectId} />
        <TelegramAlertsCard projectId={targets.projectId} />
      </div>
    </section>
  );
}

type CardProps = { targets: EnergyProjectTargetsDto; busy: boolean; onSave: (body: EnergyProjectTargetsInputDto) => Promise<boolean> };

function Card({ icon, tone, title, subtitle, action, children, className }: {
  icon: EnergyIconName;
  tone: "green" | "teal" | "indigo" | "amber" | "blue";
  title: string;
  subtitle?: string | undefined;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`${styles.card} ${className ?? ""}`}>
      <header className={styles.cardHeader}>
        <span className={`${styles.icon} ${styles[tone]}`} aria-hidden="true"><EnergyIcon name={icon} className="h-[18px] w-[18px]" /></span>
        <div className={styles.cardTitle}>
          <h4>{title}</h4>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {action && <div className={styles.cardAction}>{action}</div>}
      </header>
      {children}
    </section>
  );
}

function BudgetCard({ targets, busy, onSave }: CardProps) {
  const t = useMessages(siteTargetsMessages);
  const { locale } = useEnergyIqLocale();
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [kwh, setKwh] = useState("");
  const currency = targets.budget?.currency ?? targets.currency;
  const money = (value: number, digits = 0) => withCurrency(currency, value.toLocaleString(intlLocale(locale), { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  const number = (value: number) => value.toLocaleString(intlLocale(locale), { maximumFractionDigits: 0 });
  const start = () => {
    setAmount(targets.budget ? String(targets.budget.monthlyAmount) : "");
    setKwh(targets.budget?.monthlyKwh ? String(targets.budget.monthlyKwh) : "");
    setEditing(true);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await onSave({ budget: { monthlyAmount: Number(amount), currency, ...(kwh.trim() ? { monthlyKwh: Number(kwh) } : {}) } });
    if (ok) setEditing(false);
  };
  const subtitle = targets.budget
    ? targets.budget.monthlyKwh
      ? t("budgetPerMonthKwh", { amount: money(targets.budget.monthlyAmount), kwh: number(targets.budget.monthlyKwh) })
      : t("budgetPerMonth", { amount: money(targets.budget.monthlyAmount) })
    : undefined;
  const action = targets.canEdit && !editing && targets.budget
    ? <button type="button" className={styles.ghost} onClick={start}>{t("edit")}</button>
    : undefined;
  return (
    <Card icon="wallet" tone="green" title={t("budgetTitle")} subtitle={subtitle} action={action} className={styles.budgetCard}>
      {editing ? (
        <form className={styles.form} onSubmit={event => void submit(event)}>
          <div className={styles.grid}>
            <label className={styles.field}><span>{t("budgetAmount")}</span>
              <span className={styles.money}><b>{withCurrency(currency, "").trim()}</b><input inputMode="decimal" required autoFocus value={amount} onChange={event => setAmount(event.target.value)} aria-label={t("budgetAmount")} placeholder="0" /></span>
            </label>
            <label className={styles.field}><span>{t("budgetKwh")}</span>
              <span className={styles.money}><input inputMode="decimal" value={kwh} onChange={event => setKwh(event.target.value)} aria-label={t("budgetKwh")} placeholder="—" /><b className={styles.suffix}>kWh</b></span>
            </label>
          </div>
          <small className={styles.hint}>{t("budgetKwhHint")}</small>
          <div className={styles.actions}>
            {targets.budget && <button type="button" className={styles.danger} disabled={busy} onClick={() => void onSave({ budget: null }).then(ok => ok && setEditing(false))}>{t("budgetRemove")}</button>}
            <button type="button" className={styles.secondary} onClick={() => setEditing(false)}>{t("cancel")}</button>
            <button type="submit" className={styles.primary} disabled={busy || !(Number(amount) > 0)}>{t("save")}</button>
          </div>
        </form>
      ) : targets.budget ? (
        targets.status?.budget ? <BudgetStatus status={targets.status.budget} /> : null
      ) : (
        <div className={styles.empty}>
          <span className={styles.emptyIcon} aria-hidden="true"><EnergyIcon name="wallet" className="h-6 w-6" /></span>
          <strong>{t("budgetEmptyTitle")}</strong>
          <p>{t("budgetNone")}</p>
          {targets.canEdit && <button type="button" className={styles.primary} onClick={start}><EnergyIcon name="plus" className="h-4 w-4" />{t("budgetAdd")}</button>}
        </div>
      )}
    </Card>
  );
}

export function BudgetStatus({ status }: { status: EnergyBudgetStatusDto }) {
  const t = useMessages(siteTargetsMessages);
  const { locale } = useEnergyIqLocale();
  const money = (value: number) => withCurrency(status.currency, value.toLocaleString(intlLocale(locale), { maximumFractionDigits: 0 }));
  const number = (value: number) => value.toLocaleString(intlLocale(locale), { maximumFractionDigits: 0 });
  const month = new Date(`${status.month}-01T00:00:00Z`).toLocaleDateString(intlLocale(locale), { timeZone: "UTC", month: "long", year: "numeric" });
  if (status.status === "no-data") return <p className={styles.quiet}>{t("budgetNoData")}</p>;
  const onMoney = status.actualCost !== undefined && status.forecastCost !== undefined;
  const target = onMoney ? status.budgetAmount : status.budgetKwh ?? 0;
  const actual = onMoney ? status.actualCost! : status.actualKwh;
  const forecast = onMoney ? status.forecastCost! : status.forecastKwh;
  const show = (value: number) => onMoney ? money(value) : `${number(value)} kWh`;
  const scale = Math.max(target, forecast, actual, 1);
  const left = target - actual;
  return (
    <div className={styles.status}>
      <div className={styles.statusLine}>
        <strong>{t("budgetMonth", { month })}</strong>
        <span className={`${styles.badge} ${styles[status.status]}`}>{t(`status.${status.status}`)}</span>
      </div>
      <dl className={styles.figures}>
        <div><dt>{onMoney ? t("budgetSpentLabel") : t("budgetUsedLabel")}</dt><dd>{show(actual)}</dd></div>
        <div><dt>{t("budgetForecastLabel")}</dt><dd className={forecast > target ? styles.warnText : undefined}>{show(forecast)}</dd></div>
        <div><dt>{left >= 0 ? t("budgetLeftLabel") : t("budgetOverLabel")}</dt><dd className={left < 0 ? styles.badText : undefined}>{show(Math.abs(left))}</dd></div>
      </dl>
      <div className={styles.bar} role="img" aria-label={onMoney ? t("budgetSpent", { spent: money(actual), budget: money(target) }) : t("budgetUsed", { used: number(actual), budget: number(target) })}>
        <span className={`${styles.barForecast} ${styles[status.status]}`} style={{ width: `${(forecast / scale) * 100}%` }} />
        <span className={`${styles.barActual} ${styles[status.status]}`} style={{ width: `${(actual / scale) * 100}%` }} />
        <span className={styles.barBudget} style={{ left: `${(target / scale) * 100}%` }} />
      </div>
      <div className={styles.legend} aria-hidden="true">
        <span><i className={`${styles.swatch} ${styles[status.status]}`} />{t("legendSpent")}</span>
        <span><i className={`${styles.swatch} ${styles.swatchLight} ${styles[status.status]}`} />{t("legendForecast")}</span>
        <span><i className={styles.marker} />{t("legendBudget")} {show(target)}</span>
      </div>
      <p className={styles.srOnly}>{onMoney ? t("budgetSpent", { spent: money(actual), budget: money(target) }) : t("budgetUsed", { used: number(actual), budget: number(target) })}. {t("budgetForecast", { value: show(forecast) })}</p>
      {status.dataThrough && <small className={styles.hint}>{t("budgetDataThrough", { date: new Date(`${status.dataThrough}T00:00:00Z`).toLocaleDateString(intlLocale(locale), { timeZone: "UTC", day: "numeric", month: "short" }) })}</small>}
      {status.costNote && <small className={styles.hint}>{t(status.costNote === "currency-differs" ? "budgetCurrencyDiffers" : "budgetTariffMissing")}</small>}
    </div>
  );
}

function CarbonCard({ targets, busy, onSave }: CardProps) {
  const t = useMessages(siteTargetsMessages);
  const [editing, setEditing] = useState(false);
  const [factor, setFactor] = useState("");
  const [year, setYear] = useState("");
  const [source, setSource] = useState("");
  const carbon = targets.carbon;
  const start = () => {
    setFactor(String(carbon.kgCo2ePerKwh));
    setYear(String(carbon.year));
    setSource(carbon.basis === "custom" ? carbon.source : "");
    setEditing(true);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await onSave({ carbon: { kgCo2ePerKwh: Number(factor), ...(year ? { year: Number(year) } : {}), ...(source.trim() ? { source: source.trim() } : {}) } });
    if (ok) setEditing(false);
  };
  return (
    <Card icon="leaf" tone="teal" title={t("carbonTitle")} action={targets.canEdit && !editing ? <button type="button" className={styles.ghost} onClick={start}>{t("edit")}</button> : undefined}>
      {editing ? (
        <form className={styles.form} onSubmit={event => void submit(event)}>
          <div className={styles.grid}>
            <label className={styles.field}><span>{t("carbonEditFactor")}</span><input inputMode="decimal" required autoFocus value={factor} onChange={event => setFactor(event.target.value)} aria-label={t("carbonEditFactor")} /></label>
            <label className={styles.field}><span>{t("carbonEditYear")}</span><input inputMode="numeric" value={year} onChange={event => setYear(event.target.value)} aria-label={t("carbonEditYear")} /></label>
          </div>
          <label className={styles.field}><span>{t("carbonEditSource")}</span><input value={source} maxLength={200} onChange={event => setSource(event.target.value)} aria-label={t("carbonEditSource")} /><small>{t("carbonEditSourceHint")}</small></label>
          <small className={styles.hint}>{t("carbonEditHint")}</small>
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => setEditing(false)}>{t("cancel")}</button>
            <button type="submit" className={styles.primary} disabled={busy || !(Number(factor) >= 0) || factor.trim() === ""}>{t("save")}</button>
          </div>
        </form>
      ) : (
        <>
          <div className={styles.factor}>
            <span className={styles.factorValue} aria-label={t("carbonFactor", { factor: carbon.kgCo2ePerKwh })}>{carbon.kgCo2ePerKwh}</span>
            <span className={styles.factorUnit} aria-hidden="true">{t("carbonUnit")}</span>
          </div>
          <p className={styles.source}>
            <span className={`${styles.tag} ${carbon.basis === "grid" ? styles.tagOfficial : styles.tagCustom}`}>{carbon.basis === "grid" ? t("carbonOfficial") : t("carbonCustom")}</span>
            <span>{carbon.source} · {carbon.year}{carbon.provisional ? ` (${t("carbonProvisional")})` : ""}</span>
          </p>
          <div className={styles.formula}>
            <strong>{t("carbonHowTitle")}</strong>
            <span>{t("carbonFormula", { factor: carbon.kgCo2ePerKwh })}</span>
            <small>{t("carbonBody")}</small>
          </div>
          {carbon.basis === "custom" && targets.canEdit && (
            <button type="button" className={styles.ghost} disabled={busy} onClick={() => void onSave({ carbon: null })}>{t("carbonUseOfficial", { factor: targets.gridCarbon.kgCo2ePerKwh })}</button>
          )}
        </>
      )}
    </Card>
  );
}

function OvernightCard({ targets, busy, onSave }: CardProps) {
  const t = useMessages(siteTargetsMessages);
  const { locale } = useEnergyIqLocale();
  const finding = targets.status?.overnight;
  const enabled = targets.overnight.enabled;
  const thresholds = THRESHOLDS.includes(targets.overnight.thresholdPct) ? THRESHOLDS : [...THRESHOLDS, targets.overnight.thresholdPct].sort((a, b) => a - b);
  const toggle = (
    <button type="button" role="switch" aria-checked={enabled} aria-label={t("overnightSwitch")} className={styles.switch} disabled={!targets.canEdit || busy}
      onClick={() => void onSave({ overnight: { enabled: !enabled } })}>
      <span />
    </button>
  );
  return (
    <Card icon="moon" tone="indigo" title={t("overnightTitle")} subtitle={enabled ? t("overnightThreshold", { pct: targets.overnight.thresholdPct }) : t("overnightOff")} action={toggle}>
      <p className={styles.quiet}>{t("overnightBody")}</p>
      {enabled ? (
        <>
          <div className={styles.sensitivity}>
            <span>{t("overnightSensitivity")}</span>
            <div role="radiogroup" aria-label={t("overnightSensitivity")} className={styles.chips}>
              {thresholds.map(pct => (
                <button key={pct} type="button" role="radio" aria-checked={targets.overnight.thresholdPct === pct} disabled={!targets.canEdit || busy}
                  onClick={() => targets.overnight.thresholdPct !== pct && void onSave({ overnight: { thresholdPct: pct } })}>{pct}%</button>
              ))}
            </div>
          </div>
          {targets.status && (finding ? (
            <p className={`${styles.callout} ${styles.calloutWarn}`}><EnergyIcon name="alert" className="h-4 w-4 shrink-0" />{t("overnightLast", {
              date: new Date(`${finding.night}T00:00:00Z`).toLocaleDateString(intlLocale(locale), { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }),
              kw: finding.nightKw, usual: finding.usualKw, pct: finding.abovePct,
            })}</p>
          ) : (
            <p className={`${styles.callout} ${styles.calloutOk}`}><EnergyIcon name="check" className="h-4 w-4 shrink-0" />{t("overnightClear")}</p>
          ))}
        </>
      ) : <p className={`${styles.callout} ${styles.calloutOff}`}>{t("overnightPaused")}</p>}
    </Card>
  );
}

function PeakCard({ targets, busy, onSave }: CardProps) {
  const t = useMessages(siteTargetsMessages);
  const { locale } = useEnergyIqLocale();
  const [editing, setEditing] = useState(false);
  const [limit, setLimit] = useState("");
  const [warn, setWarn] = useState(90);
  const peak = targets.peak;
  const status = targets.status?.peak;
  const kw = (value: number) => value.toLocaleString(intlLocale(locale), { maximumFractionDigits: 1 });
  const start = () => { setLimit(peak.limitKw ? String(peak.limitKw) : ""); setWarn(peak.warnPct); setEditing(true); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await onSave({ peak: { limitKw: limit.trim() ? Number(limit) : null, warnPct: warn } });
    if (ok) setEditing(false);
  };
  const toggle = (
    <button type="button" role="switch" aria-checked={peak.enabled} aria-label={t("peakSwitch")} className={styles.switch} disabled={!targets.canEdit || busy}
      onClick={() => void onSave({ peak: { enabled: !peak.enabled } })}>
      <span />
    </button>
  );
  const subtitle = !peak.enabled ? t("peakOff") : peak.limitKw ? t("peakSubtitleLimit", { limit: kw(peak.limitKw), pct: peak.warnPct }) : t("peakSubtitleNoLimit");
  const when = status ? new Intl.DateTimeFormat(intlLocale(locale), { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Singapore" }).format(new Date(status.peakAt)) : "";
  const share = status?.limitKw ? Math.min(100, status.peakKw / status.limitKw * 100) : 0;
  return (
    <Card icon="bolt" tone="amber" title={t("peakTitle")} subtitle={subtitle} action={toggle}>
      <p className={styles.quiet}>{t("peakBody")}</p>
      {!peak.enabled ? <p className={`${styles.callout} ${styles.calloutOff}`}>{t("peakPaused")}</p> : (
        <>
          {targets.status && (status ? (
            <div className={styles.status}>
              <span className={styles.hint}>{t("peakThisMonth")}</span>
              <div className={styles.peakNow}><strong>{kw(status.peakKw)} kW</strong><span className={styles.hint}>{t("peakSetAt", { when })}</span></div>
              {status.limitKw && <>
                <div className={styles.peakMeter} role="img" aria-label={t(status.limitStatus === "over" ? "peakStatusOver" : status.limitStatus === "near" ? "peakStatusNear" : "peakStatusOk", { pct: Math.round(status.peakKw / status.limitKw * 100) })}>
                  <span className={status.limitStatus === "over" ? styles.over : status.limitStatus === "near" ? styles.near : undefined} style={{ width: `${share}%` }} />
                </div>
                <small className={styles.hint}>{t(status.limitStatus === "over" ? "peakStatusOver" : status.limitStatus === "near" ? "peakStatusNear" : "peakStatusOk", { pct: Math.round(status.peakKw / status.limitKw * 100) })}</small>
              </>}
              {status.peakHoursOnly && <small className={styles.hint}>{t("peakHoursOnly")}</small>}
              {status.demandCharge && <small className={styles.hint}>{t("peakCharge", {
                amount: withCurrency(status.demandCharge.currency, status.demandCharge.amount.toLocaleString(intlLocale(locale), { maximumFractionDigits: 0 })),
                rate: withCurrency(status.demandCharge.currency, status.demandCharge.perKwMonth.toLocaleString(intlLocale(locale), { minimumFractionDigits: 2, maximumFractionDigits: 2 })),
              })}</small>}
            </div>
          ) : <p className={styles.quiet}>{t("peakNoData")}</p>)}
          {editing ? (
            <form className={styles.form} onSubmit={event => void submit(event)}>
              <label className={styles.field}><span>{t("peakLimitLabel")}</span>
                <span className={styles.money}><input inputMode="decimal" autoFocus value={limit} onChange={event => setLimit(event.target.value)} aria-label={t("peakLimitLabel")} placeholder="—" /><b className={styles.suffix}>kW</b></span>
                <small>{t("peakLimitHint")}</small>
              </label>
              <div className={styles.sensitivity}>
                <span>{t("peakWarnLabel")}</span>
                <div role="radiogroup" aria-label={t("peakWarnLabel")} className={styles.chips}>
                  {(WARN_LEVELS.includes(warn) ? WARN_LEVELS : [...WARN_LEVELS, warn].sort((a, b) => a - b)).map(pct => (
                    <button key={pct} type="button" role="radio" aria-checked={warn === pct} onClick={() => setWarn(pct)}>{pct}%</button>
                  ))}
                </div>
              </div>
              <div className={styles.actions}>
                <button type="button" className={styles.secondary} onClick={() => setEditing(false)}>{t("cancel")}</button>
                <button type="submit" className={styles.primary} disabled={busy || (limit.trim() !== "" && !(Number(limit) > 0))}>{t("save")}</button>
              </div>
            </form>
          ) : targets.canEdit && (
            <div className={styles.actions}>
              {peak.limitKw && <button type="button" className={styles.ghost} disabled={busy} onClick={() => void onSave({ peak: { limitKw: null } })}>{t("peakRemoveLimit")}</button>}
              <button type="button" className={styles.secondary} onClick={start}>{t("edit")}</button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/** Unusual hourly use alerts for the site: on unless someone turns them off. Kept with the meter alerts, not the targets. */
export function PatternCard({ projectId }: { projectId: string }) {
  const t = useMessages(siteTargetsMessages);
  // Kept with the site it was read for, so another site never shows this one's setting while its own loads.
  const [loaded, setLoaded] = useState<{ projectId: string; settings: MeterAlertSettingsDto | null; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    getMeterAlertSettings(projectId)
      .then((value) => { if (alive) setLoaded({ projectId, settings: value, failed: false }); })
      .catch(() => { if (alive) setLoaded({ projectId, settings: null, failed: true }); });
    return () => { alive = false; };
  }, [projectId]);
  const current = loaded?.projectId === projectId ? loaded : null;
  const settings = current?.settings ?? null;
  const failed = current?.failed ?? false;
  const setSettings = (value: MeterAlertSettingsDto) => setLoaded({ projectId, settings: value, failed: false });
  const setFailed = () => setLoaded({ projectId, settings, failed: true });
  const enabled = settings?.patternAlerts ?? true;
  const toggle = async () => {
    setBusy(true);
    try {
      setSettings(await updateMeterAlertSettings(projectId, { patternAlerts: !enabled }));
    } catch {
      setFailed();
    } finally {
      setBusy(false);
    }
  };
  const action = settings && (
    <button type="button" role="switch" aria-checked={enabled} aria-label={t("patternSwitch")} className={styles.switch} disabled={!settings.canEditPattern || busy} onClick={() => void toggle()}>
      <span />
    </button>
  );
  return (
    <Card icon="spark" tone="teal" title={t("patternTitle")} subtitle={settings ? t(enabled ? "patternOn" : "patternOff") : undefined} action={action}>
      <p className={styles.quiet}>{t("patternBody")}</p>
      {failed && <p role="alert" className={`${styles.callout} ${styles.calloutWarn}`}><EnergyIcon name="alert" className="h-4 w-4 shrink-0" />{t("patternLoadFailed")}</p>}
      {settings && !enabled && <p className={`${styles.callout} ${styles.calloutOff}`}>{t("patternPaused")}</p>}
      <small className={styles.hint}>{t("neverUsedHint")}</small>
    </Card>
  );
}

const VOLTAGE_LIMITS = { minVolts: 150, maxVolts: 250, minMinutes: 5, maxMinutes: 180 };

/**
 * The low-voltage alert (apps/api energy-voltage-alerts.ts): its switch, the level it raises below, the level that
 * counts as back to normal, and how long the voltage must stay low. Shown once the server says it has the alert.
 */
export function VoltageCard({ projectId }: { projectId: string }) {
  const t = useMessages(siteTargetsMessages);
  const [loaded, setLoaded] = useState<{ projectId: string; settings: MeterAlertSettingsDto | null; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ low: string; clear: string; minutes: string } | null>(null);
  useEffect(() => {
    let alive = true;
    getMeterAlertSettings(projectId)
      .then((value) => { if (alive) setLoaded({ projectId, settings: value, failed: false }); })
      .catch(() => { if (alive) setLoaded({ projectId, settings: null, failed: true }); });
    return () => { alive = false; };
  }, [projectId]);
  const current = loaded?.projectId === projectId ? loaded : null;
  const settings = current?.settings ?? null;
  const voltage = settings?.voltageAlerts;
  if (current && !current.failed && !voltage) return null;
  const limits = settings?.voltageAlertLimits ?? VOLTAGE_LIMITS;
  const save = async (body: Partial<VoltageAlertSettings>) => {
    setBusy(true);
    try {
      setLoaded({ projectId, settings: await updateMeterAlertSettings(projectId, { voltageAlerts: body }), failed: false });
      setDraft(null);
    } catch {
      setLoaded({ projectId, settings, failed: true });
    } finally {
      setBusy(false);
    }
  };
  const next = draft ? { lowVolts: Number(draft.low), clearVolts: Number(draft.clear), minutes: Number(draft.minutes) } : null;
  const inRange = (value: number) => draft !== null && Number.isFinite(value) && value >= limits.minVolts && value <= limits.maxVolts;
  const valid = Boolean(next && draft!.low.trim() && draft!.clear.trim() && inRange(next.lowVolts) && inRange(next.clearVolts) && next.clearVolts > next.lowVolts
    && Number.isInteger(next.minutes) && next.minutes >= limits.minMinutes && next.minutes <= limits.maxMinutes);
  const action = voltage && (
    <button type="button" role="switch" aria-checked={voltage.enabled} aria-label={t("voltageSwitch")} className={styles.switch} disabled={!settings!.canEditPattern || busy} onClick={() => void save({ enabled: !voltage.enabled })}>
      <span />
    </button>
  );
  const subtitle = voltage ? (voltage.enabled ? t("voltageSubtitle", { low: voltage.lowVolts, minutes: voltage.minutes }) : t("patternOff")) : undefined;
  return (
    <Card icon="bolt" tone="amber" title={t("voltageTitle")} subtitle={subtitle} action={action}>
      <p className={styles.quiet}>{t("voltageBody")}</p>
      {current?.failed && <p role="alert" className={`${styles.callout} ${styles.calloutWarn}`}><EnergyIcon name="alert" className="h-4 w-4 shrink-0" />{t("patternLoadFailed")}</p>}
      {voltage && !voltage.enabled && <p className={`${styles.callout} ${styles.calloutOff}`}>{t("voltagePaused")}</p>}
      {voltage && voltage.enabled && (draft ? (
        <form className={styles.form} noValidate onSubmit={(event) => { event.preventDefault(); if (valid && next) void save(next); }}>
          <div className={styles.addRow}>
            <label className={styles.field}><span>{t("voltageLowLabel")}</span>
              <span className={styles.money}><input inputMode="decimal" autoFocus value={draft.low} onChange={(event) => setDraft({ ...draft, low: event.target.value })} aria-label={t("voltageLowLabel")} /><b className={styles.suffix}>V</b></span>
            </label>
            <label className={styles.field}><span>{t("voltageClearLabel")}</span>
              <span className={styles.money}><input inputMode="decimal" value={draft.clear} onChange={(event) => setDraft({ ...draft, clear: event.target.value })} aria-label={t("voltageClearLabel")} /><b className={styles.suffix}>V</b></span>
            </label>
            <label className={styles.field}><span>{t("voltageMinutesLabel")}</span>
              <span className={styles.money}><input inputMode="numeric" value={draft.minutes} onChange={(event) => setDraft({ ...draft, minutes: event.target.value })} aria-label={t("voltageMinutesLabel")} /><b className={styles.suffix}>{t("voltageMinutesSuffix")}</b></span>
            </label>
          </div>
          {!valid && <small role="alert" className={styles.badText}>{t("voltageInvalid", { min: limits.minVolts, max: limits.maxVolts, minMinutes: limits.minMinutes, maxMinutes: limits.maxMinutes })}</small>}
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => setDraft(null)}>{t("cancel")}</button>
            <button type="submit" className={styles.primary} disabled={busy || !valid}>{t("save")}</button>
          </div>
        </form>
      ) : (
        <>
          <p className={styles.quiet}>{t("voltageLevels", { low: voltage.lowVolts, clear: voltage.clearVolts, minutes: voltage.minutes })}</p>
          {settings!.canEditPattern && (
            <div className={styles.actions}>
              <button type="button" className={styles.secondary} onClick={() => setDraft({ low: String(voltage.lowVolts), clear: String(voltage.clearVolts), minutes: String(voltage.minutes) })}>{t("edit")}</button>
            </div>
          )}
        </>
      ))}
      <small className={styles.hint}>{t("voltageHint")}</small>
    </Card>
  );
}

function AlertsCard({ targets, busy, onSave }: CardProps) {
  const t = useMessages(siteTargetsMessages);
  const [other, setOther] = useState("");
  const [invalid, setInvalid] = useState(false);
  const custom = (targets.alertEmails?.length ?? 0) > 0;
  const recipients = targets.alertRecipients;
  const team = (targets.alertTeam ?? []).filter(member => !recipients.includes(member.email));
  const saveList = (emails: string[]) => onSave({ alertEmails: emails.length > 0 ? [...new Set(emails)] : null });
  const add = async (email: string) => {
    const value = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(value)) { setInvalid(true); return; }
    setInvalid(false);
    if (await saveList([...recipients, value])) setOther("");
  };
  return (
    <Card icon="bell" tone="blue" title={t("alertsTitle")} subtitle={custom ? t("alertsSubtitleCustom", { count: recipients.length }) : t("alertsSubtitleDefault")}>
      <p className={styles.quiet}>{t("alertsBody")}</p>
      {recipients.length === 0
        ? <p className={`${styles.callout} ${styles.calloutWarn}`}><EnergyIcon name="alert" className="h-4 w-4 shrink-0" />{t("alertsNobody")}</p>
        : <ul className={styles.recipients}>{recipients.map(email => (
          <li key={email}><span>{email}</span>{targets.canEdit && custom && (
            <button type="button" aria-label={t("alertsRemove", { email })} disabled={busy} onClick={() => void saveList(recipients.filter(item => item !== email))}><EnergyIcon name="close" className="h-3 w-3" /></button>
          )}</li>
        ))}</ul>}
      {targets.canEdit && (
        <form className={styles.form} noValidate onSubmit={event => { event.preventDefault(); void add(other); }}>
          <div className={styles.addRow}>
            {team.length > 0 && (
              <label className={styles.field}><span>{t("alertsTeam")}</span>
                <select value="" disabled={busy} onChange={event => event.target.value && void add(event.target.value)} aria-label={t("alertsTeam")}>
                  <option value="">—</option>
                  {team.map(member => <option key={member.email} value={member.email}>{member.name ? `${member.name} (${member.email})` : member.email}</option>)}
                </select>
              </label>
            )}
            <label className={styles.field}><span>{t("alertsOther")}</span>
              <input type="email" value={other} onChange={event => { setOther(event.target.value); setInvalid(false); }} aria-label={t("alertsOther")} placeholder="name@company.com" aria-invalid={invalid} />
            </label>
            <button type="submit" className={styles.primary} disabled={busy || other.trim() === ""}>{t("alertsAdd")}</button>
          </div>
          {invalid && <small role="alert" className={styles.badText}>{t("alertsInvalid")}</small>}
          {custom && <button type="button" className={styles.ghost} disabled={busy} onClick={() => void saveList([])}>{t("alertsUseDefault")}</button>}
        </form>
      )}
      {targets.emailMode && targets.emailMode !== "smtp" && <small className={styles.hint}>{t("alertsEmailOff")}</small>}
    </Card>
  );
}
