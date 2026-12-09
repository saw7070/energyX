"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { configApi, type TelegramBotStatusDto } from "../../../lib/config-api";
import { useMessages } from "../_components/energyiq-locale";
import { EnergyIcon } from "../_components/icons";
import styles from "./admin-telegram-bot.module.css";
import { telegramBotMessages } from "./admin-telegram-bot-messages";

type Client = Pick<typeof configApi, "getTelegramBot" | "saveTelegramBot" | "removeTelegramBot">;
type MessageKey = Extract<keyof typeof telegramBotMessages.en, string>;

/** The same shape the server checks (energy-telegram-token.ts): the bot's number, a colon, then the secret part. */
const TOKEN_PATTERN = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/u;

/** What a refused save or removal means, in words the page shows. */
const errorKey = (reason: unknown, fallback: MessageKey): MessageKey => {
  const { message, code, status } = (reason && typeof reason === "object" ? reason : {}) as { message?: unknown; code?: unknown; status?: unknown };
  const text = typeof message === "string" ? message : "";
  if (text.includes("ENERGYIQ_TELEGRAM_TOKEN_INVALID")) return "error.invalid";
  if (text.includes("ENERGYIQ_TELEGRAM_TOKEN_REJECTED")) return "error.rejected";
  if (text.includes("ENERGYIQ_TELEGRAM_UNREACHABLE")) return "error.unreachable";
  if (text.includes("ENERGYIQ_TELEGRAM_RATE_LIMITED")) return "error.rateLimited";
  if (text.includes("ENERGYIQ_TELEGRAM_CHECK_FAILED")) return "error.checkFailed";
  if (text.includes("ENERGYIQ_TELEGRAM_ENCRYPTION_NOT_CONFIGURED") || code === "SECRET_MASTER_KEY_REQUIRED") return "error.encryption";
  if (code === "FORBIDDEN" || status === 403) return "error.forbidden";
  return fallback;
};

/**
 * Admin → Telegram bot, for platform super admins: whether Telegram alerts are on, which bot sends them, and where its
 * token comes from (saved here, or the server setting). A token pasted here is checked with Telegram and stored
 * encrypted on the server; it never comes back to the browser. Made to work from a phone.
 */
export function AdminTelegramBot({ client = configApi }: { client?: Client }) {
  const t = useMessages(telegramBotMessages);
  const [status, setStatus] = useState<TelegramBotStatusDto | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const read = useCallback(() => client.getTelegramBot().then(
    (next) => { setStatus(next); setLoadFailed(false); setError(null); },
    (reason: unknown) => { setLoadFailed(true); setError(errorKey(reason, "error.load")); },
  ), [client]);
  useEffect(() => { void read(); }, [read]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const typed = token.trim();
    setNotice(null);
    if (!typed) { setError("error.empty"); return; }
    if (!TOKEN_PATTERN.test(typed)) { setError("error.invalid"); return; }
    setBusy("save"); setError(null); setConfirmRemove(false);
    try {
      const next = await client.saveTelegramBot(typed);
      setStatus(next);
      setToken("");
      setNotice(next.botUsername ? t("saved", { bot: next.botUsername }) : t("savedNoName"));
    } catch (reason) {
      setError(errorKey(reason, "error.save"));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy("remove"); setError(null); setNotice(null);
    try {
      const next = await client.removeTelegramBot();
      setStatus(next);
      setConfirmRemove(false);
      setNotice(next.configured ? t("removedServer") : t("removedOff"));
    } catch (reason) {
      setError(errorKey(reason, "error.remove"));
    } finally {
      setBusy(null);
    }
  };

  const on = Boolean(status?.configured);
  const encryptionOff = status ? !status.encryptionReady : false;
  const tokenLabel = status?.source === "admin" ? t("tokenLabelReplace") : t("tokenLabel");

  return <div className={styles.page}>
    <section className={styles.card} aria-label={t("title")} data-status={status ? (on ? "on" : "off") : undefined}>
      <header className={styles.header}>
        <span className={styles.icon} aria-hidden="true"><EnergyIcon name="send" /></span>
        <div className={styles.heading}>
          <h2>{t("title")}</h2>
          <p>{t("intro")}</p>
        </div>
        {status && <span className={styles.badge}>{on ? t("on") : t("off")}</span>}
      </header>

      {!status && !loadFailed && <p role="status" className={styles.quiet}>{t("loading")}</p>}
      {loadFailed && <div role="alert" className={styles.error}>
        <span>{t(error ?? "error.load")}</span>
        <button type="button" className={styles.secondary} onClick={() => void read()}>{t("retry")}</button>
      </div>}

      {status && <>
        <dl className={styles.facts}>
          <div>
            <dt>{t("bot")}</dt>
            <dd>{status.botUsername ? `@${status.botUsername}` : on ? <span className={styles.muted}>{t("botUnknown")}</span> : <span className={styles.muted}>{t("none")}</span>}</dd>
          </div>
          <div>
            <dt>{t("source")}</dt>
            <dd>{status.source === "admin" ? t("source.admin") : status.source === "server" ? t("source.server") : <span className={styles.muted}>{t("source.none")}</span>}</dd>
          </div>
        </dl>
        {!on && <p className={styles.note}>{t("offNote")}</p>}
        {status.source === "server" && <p className={styles.note}>{t("serverNote")}</p>}
        {encryptionOff && <p role="alert" className={styles.warning}><EnergyIcon name="alert" />{t("error.encryption")}</p>}

        <form className={styles.form} noValidate onSubmit={(event) => void save(event)}>
          <label className={styles.field}>
            <span>{tokenLabel}</span>
            <input
              type="password"
              name="telegram-bot-token"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={200}
              placeholder={t("tokenPlaceholder")}
              value={token}
              disabled={busy !== null || encryptionOff}
              aria-invalid={error === "error.invalid" || error === "error.rejected" || error === "error.empty"}
              onChange={(event) => { setToken(event.target.value); setError(null); setNotice(null); }}
            />
          </label>
          <button type="submit" className={styles.primary} disabled={busy !== null || encryptionOff || !token.trim()}>
            {busy === "save" ? t("saving") : t("save")}
          </button>
        </form>
        <small className={styles.hint}>{t("tokenHint")}</small>

        {error && !loadFailed && <p role="alert" className={styles.error}>{t(error)}</p>}
        {notice && <p role="status" className={styles.success}><EnergyIcon name="check" />{notice}</p>}

        {status.source === "admin" && (confirmRemove
          ? <div className={styles.confirm} role="group" aria-label={t("removeQuestion")}>
            <p><strong>{t("removeQuestion")}</strong> {t("removeConsequence")}</p>
            <div className={styles.actions}>
              <button type="button" className={styles.danger} disabled={busy !== null} onClick={() => void remove()}>{busy === "remove" ? t("removing") : t("removeConfirm")}</button>
              <button type="button" className={styles.secondary} disabled={busy !== null} onClick={() => setConfirmRemove(false)}>{t("cancel")}</button>
            </div>
          </div>
          : <div className={styles.actions}>
            <button type="button" className={styles.secondary} disabled={busy !== null} onClick={() => { setConfirmRemove(true); setNotice(null); setError(null); }}>{t("remove")}</button>
          </div>)}
      </>}
    </section>

    <section className={styles.guide} aria-label={t("guideTitle")}>
      <h3>{t("guideTitle")}</h3>
      <ol>
        <li>{t("guideStep1")}</li>
        <li>{t("guideStep2")}</li>
        <li>{t("guideStep3")}</li>
      </ol>
    </section>
  </div>;
}
