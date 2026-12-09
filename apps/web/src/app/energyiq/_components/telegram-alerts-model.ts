/**
 * A site's Telegram alerts, as the API keeps them (apps/api energy-telegram-api.ts): whether the server can send (it has
 * a bot token), and the site's alerts chat and operations chat. The IDs come only to the people who may change them.
 * The shapes match `GET|PUT /api/v1/energy/projects/:id/telegram-alerts` and `POST …/telegram-alerts/test` field for field.
 */
import { configApi } from "../../../lib/config-api";

export type TelegramChatRole = "alerts" | "operations";
export type TelegramFailureReason = "not-configured" | "chat-not-found" | "bot-not-in-chat" | "chat-upgraded" | "token-rejected" | "rate-limited" | "unreachable" | "failed";

export type TelegramAlertsDto = {
  projectId: string;
  /** Whether there is a Telegram bot token (saved in Admin console → Telegram bot, or the server setting); without one nothing is sent. */
  enabled: boolean;
  canEdit: boolean;
  alertsChatSet: boolean;
  operationsChatSet: boolean;
  alertsChatId?: string;
  operationsChatId?: string;
};

export type TelegramTestResultDto = { sent: boolean; reason?: TelegramFailureReason; newChatId?: string };

/** A numeric chat ID (groups start with a minus sign), or @name for a public channel; the server checks the same. */
export const TELEGRAM_CHAT_ID_PATTERN = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/u;

export const getTelegramAlerts = (projectId: string): Promise<TelegramAlertsDto> =>
  Promise.resolve().then(() => configApi.telegramAlertsRequest<TelegramAlertsDto>(projectId));
export const updateTelegramAlerts = (projectId: string, body: { alertsChatId?: string | null; operationsChatId?: string | null }): Promise<TelegramAlertsDto> =>
  Promise.resolve().then(() => configApi.telegramAlertsRequest<TelegramAlertsDto>(projectId, "", { method: "PUT", body: JSON.stringify(body) }));
export const sendTelegramTest = (projectId: string, body: { role: TelegramChatRole; chatId?: string }): Promise<TelegramTestResultDto> =>
  Promise.resolve().then(() => configApi.telegramAlertsRequest<TelegramTestResultDto>(projectId, "test", { method: "POST", body: JSON.stringify(body) }));
