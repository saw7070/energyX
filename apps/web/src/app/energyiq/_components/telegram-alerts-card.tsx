"use client";

import { useEffect, useState, type FormEvent } from "react";

import { useMessages } from "./energyiq-locale";
import { friendlyErrorMessage } from "./friendly-error";
import { EnergyIcon } from "./icons";
import styles from "./site-targets.module.css";
import { telegramAlertsMessages } from "./telegram-alerts-messages";
import {
  getTelegramAlerts,
  sendTelegramTest,
  TELEGRAM_CHAT_ID_PATTERN,
  updateTelegramAlerts,
  type TelegramAlertsDto,
  type TelegramChatRole,
  type TelegramTestResultDto,
} from "./telegram-alerts-model";

type Drafts = Record<TelegramChatRole, string>;
type TestState = { role: TelegramChatRole } & ({ sending: true } | { sending: false; message: string; ok: boolean });

/**
 * A site's Telegram alerts, beside its alert emails: the alerts chat (every alert) and the operations chat (meters and
 * gateways offline, so someone can check on site), each with a test message, and how to find a group's chat ID.
 * People who may not change them see only whether each chat is set.
 */
export function TelegramAlertsCard({ projectId }: { projectId: string }) {
  const t = useMessages(telegramAlertsMessages);
  // Kept with the site it was read for, so another site never shows this one's chats while its own load.
  const [loaded, setLoaded] = useState<{ projectId: string; settings: TelegramAlertsDto | null; failed: boolean } | null>(null);
  const [drafts, setDrafts] = useState<Drafts>({ alerts: "", operations: "" });
  const [invalid, setInvalid] = useState<TelegramChatRole | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState | null>(null);

  useEffect(() => {
    let alive = true;
    const settle = (settings: TelegramAlertsDto | null) => {
      if (!alive) return;
      setLoaded({ projectId, settings, failed: !settings });
      setDrafts({ alerts: settings?.alertsChatId ?? "", operations: settings?.operationsChatId ?? "" });
      setNotice(null);
      setError(null);
      setTest(null);
      setInvalid(null);
    };
    getTelegramAlerts(projectId).then(settle, () => settle(null));
    return () => { alive = false; };
  }, [projectId]);

  const current = loaded?.projectId === projectId ? loaded : null;
  const settings = current?.settings ?? null;
  const failed = current?.failed ?? false;
  const saved: Drafts = { alerts: settings?.alertsChatId ?? "", operations: settings?.operationsChatId ?? "" };
  const changed = drafts.alerts.trim() !== saved.alerts || drafts.operations.trim() !== saved.operations;
  const valid = (value: string) => value.trim() === "" || TELEGRAM_CHAT_ID_PATTERN.test(value.trim());

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const bad = (["alerts", "operations"] as const).find((role) => !valid(drafts[role]));
    if (bad) { setInvalid(bad); return; }
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const settings = await updateTelegramAlerts(projectId, { alertsChatId: drafts.alerts.trim() || null, operationsChatId: drafts.operations.trim() || null });
      setLoaded({ projectId, settings, failed: false });
      setDrafts({ alerts: settings.alertsChatId ?? "", operations: settings.operationsChatId ?? "" });
      setNotice(t("saved"));
    } catch (reason) {
      setError(friendlyErrorMessage(reason, { fallback: t("saveFailed") }));
    } finally {
      setBusy(false);
    }
  };

  const explain = (result: TelegramTestResultDto): string => {
    if (result.sent) return t("test.sent");
    const reason = result.reason ?? "failed";
    return reason === "chat-upgraded" ? t("test.chat-upgraded", { id: result.newChatId ?? "" }) : t(`test.${reason}`);
  };
  const sendTest = async (role: TelegramChatRole) => {
    const typed = drafts[role].trim();
    // The operations chat falls back to the alerts chat, as the alerts themselves do.
    const chatId = typed || (role === "operations" ? drafts.alerts.trim() : "");
    if (!chatId) { setTest({ role, sending: false, ok: false, message: t("testEmpty") }); return; }
    if (!valid(chatId)) { setInvalid(typed ? role : "alerts"); return; }
    setTest({ role, sending: true });
    try {
      const result = await sendTelegramTest(projectId, { role, chatId });
      setTest({ role, sending: false, ok: result.sent, message: explain(result) });
    } catch (reason) {
      setTest({ role, sending: false, ok: false, message: friendlyErrorMessage(reason, { fallback: t("test.failed") }) });
    }
  };

  const subtitle = !settings ? undefined
    : !settings.alertsChatSet && !settings.operationsChatSet ? t("subtitleOff")
      : settings.enabled ? t("subtitleOn") : t("subtitleWaiting");

  const field = (role: TelegramChatRole) => {
    const label = t(role === "alerts" ? "alertsChat" : "operationsChat");
    const result = test?.role === role ? test : null;
    return (
      <div className="grid gap-1.5">
        <div className={styles.addRow}>
          <label className={styles.field}><span>{label}</span>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              value={drafts[role]}
              placeholder={t("chatPlaceholder")}
              aria-label={label}
              aria-invalid={invalid === role}
              onChange={(event) => { setDrafts({ ...drafts, [role]: event.target.value }); setInvalid(null); setNotice(null); if (test?.role === role) setTest(null); }}
            />
          </label>
          <button type="button" className={styles.secondary} disabled={busy || test?.sending === true} aria-label={t(role === "alerts" ? "testAlertsLabel" : "testOperationsLabel")} onClick={() => void sendTest(role)}>
            <EnergyIcon name="send" className="h-4 w-4" />{result?.sending ? t("testing") : t("test")}
          </button>
        </div>
        <small className={styles.hint}>{t(role === "alerts" ? "alertsChatHint" : "operationsChatHint")}</small>
        {invalid === role && <small role="alert" className={styles.badText}>{t("invalid")}</small>}
        {result && !result.sending && <small role="status" className={result.ok ? styles.hint : styles.badText}>{result.message}</small>}
      </div>
    );
  };

  return (
    <section className={styles.card} aria-label={t("title")}>
      <header className={styles.cardHeader}>
        <span className={`${styles.icon} ${styles.indigo}`} aria-hidden="true"><EnergyIcon name="send" className="h-[18px] w-[18px]" /></span>
        <div className={styles.cardTitle}>
          <h4>{t("title")}</h4>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </header>
      <p className={styles.quiet}>{t("body")}</p>
      {!current && <p role="status" className={styles.quiet}>{t("loading")}</p>}
      {failed && <p role="alert" className={`${styles.callout} ${styles.calloutWarn}`}><EnergyIcon name="alert" className="h-4 w-4 shrink-0" />{t("loadFailed")}</p>}
      {settings && !settings.enabled && <p className={`${styles.callout} ${styles.calloutOff}`}>{t("serverOff")}</p>}
      {settings && !settings.canEdit && (
        <ul className="m-0 grid list-none gap-1 p-0 text-[13px]">
          <li><strong>{t("alertsChat")}</strong>: {t(settings.alertsChatSet ? "set" : "notSet")}</li>
          <li><strong>{t("operationsChat")}</strong>: {t(settings.operationsChatSet ? "set" : settings.alertsChatSet ? "usesAlertsChat" : "notSet")}</li>
        </ul>
      )}
      {settings?.canEdit && (
        <form className={styles.form} noValidate onSubmit={(event) => void save(event)}>
          {field("alerts")}
          {field("operations")}
          {error && <small role="alert" className={styles.badText}>{error}</small>}
          <div className={styles.actions}>
            <button type="submit" className={styles.primary} disabled={busy || !changed}>{t("save")}</button>
          </div>
        </form>
      )}
      {current && notice && <p role="status" className={`${styles.callout} ${styles.calloutOk}`}><EnergyIcon name="check" className="h-4 w-4 shrink-0" />{notice}</p>}
      {settings?.canEdit && (
        <details className={styles.hint}>
          <summary className="cursor-pointer font-semibold">{t("helpTitle")}</summary>
          <ol className="mt-2 grid list-decimal gap-1.5 pl-5">
            <li>{t("helpStep1")}</li>
            <li>{t("helpStep2")}</li>
            <li>{t("helpStep3")}</li>
          </ol>
        </details>
      )}
    </section>
  );
}
