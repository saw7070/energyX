import { environmentSubject } from "../deployment-environment.js";

/**
 * Sends a message to a Telegram chat through the Bot API (sendMessage). By default the bot's token is the server
 * setting TELEGRAM_BOT_TOKEN; `options.token` reads it from elsewhere instead (energy-telegram-token.ts: the token a
 * super admin saved in Admin → Telegram bot, else the server setting). The token is read again for every check of
 * `enabled` and every message, so a token saved or removed takes effect without restarting anything. Without one
 * nothing is sent and `enabled` is false. The token is only ever put in the request address: it is never logged,
 * stored, or put in an error.
 *
 * Each request gives up after 10 seconds, so Telegram being slow or unreachable never holds up an alert check for
 * long. Failures come back as a TelegramSendError with a short reason the settings page can explain.
 */
export const TELEGRAM_API_BASE = "https://api.telegram.org";
export const TELEGRAM_TIMEOUT_MS = 10_000;
/** Telegram refuses messages longer than 4,096 characters. */
const MAX_TEXT = 4_000;

export type TelegramFailureReason =
  | "not-configured"
  | "chat-not-found"
  | "bot-not-in-chat"
  | "chat-upgraded"
  | "token-rejected"
  | "rate-limited"
  | "unreachable"
  | "failed";

export class TelegramSendError extends Error {
  constructor(readonly reason: TelegramFailureReason, message: string, readonly newChatId?: string) {
    super(message);
  }
}

export type TelegramDelivery = {
  /** Whether there is a bot token right now (saved in Admin → Telegram bot, or the server setting). */
  readonly enabled: boolean;
  send(chatId: string, text: string): Promise<void>;
};

type TelegramReply = { ok?: unknown; description?: unknown; error_code?: unknown; parameters?: { migrate_to_chat_id?: unknown } };

export type TelegramOptions = { fetch?: typeof fetch; timeoutMs?: number };

export const createTelegramDelivery = (
  env: Record<string, string | undefined> = process.env,
  options: TelegramOptions & {
    /** Where the bot token comes from, read at every use; TELEGRAM_BOT_TOKEN by default. */
    token?: () => string | undefined;
  } = {},
): TelegramDelivery => {
  const readToken = options.token ?? (() => env.TELEGRAM_BOT_TOKEN);
  const currentToken = (): string | undefined => {
    try {
      return readToken()?.trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
  return {
    get enabled() {
      return currentToken() !== undefined;
    },
    async send(chatId, text) {
      const token = currentToken();
      if (!token) throw new TelegramSendError("not-configured", "ENERGYIQ_TELEGRAM_NOT_CONFIGURED");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status: number;
      let reply: TelegramReply;
      try {
        const response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: clip(environmentSubject(text, env)),
            // A preview of the EnergyX sign-in page under every alert says nothing.
            link_preview_options: { is_disabled: true },
          }),
          signal: controller.signal,
        });
        status = response.status;
        try {
          reply = (await response.json()) as TelegramReply;
        } catch {
          reply = {};
        }
        if (response.ok && reply.ok !== false) return;
      } catch (error) {
        if (error instanceof TelegramSendError) throw error;
        throw new TelegramSendError("unreachable", controller.signal.aborted ? "ENERGYIQ_TELEGRAM_TIMEOUT" : "ENERGYIQ_TELEGRAM_UNREACHABLE");
      } finally {
        clearTimeout(timer);
      }
      const description = clean(reply.description, token);
      const lower = description.toLowerCase();
      const moved = reply.parameters?.migrate_to_chat_id;
      const newChatId = typeof moved === "number" || (typeof moved === "string" && /^-?\d{1,20}$/u.test(moved)) ? String(moved) : undefined;
      const reason: TelegramFailureReason = newChatId
        ? "chat-upgraded"
        : status === 401 || status === 404
          ? "token-rejected"
          : status === 429
            ? "rate-limited"
            : lower.includes("chat not found")
              ? "chat-not-found"
              : status === 403 || lower.includes("not a member") || lower.includes("kicked") || lower.includes("blocked")
                ? "bot-not-in-chat"
                : "failed";
      throw new TelegramSendError(reason, `ENERGYIQ_TELEGRAM_SEND_FAILED:${status}${description ? `:${description}` : ""}`, newChatId);
    },
  };
};

export type TelegramBotCheck =
  | { ok: true; username?: string }
  | { ok: false; reason: Extract<TelegramFailureReason, "token-rejected" | "rate-limited" | "unreachable" | "failed"> };

/**
 * Asks Telegram which bot a token belongs to (the Bot API's getMe), to check a token before it is saved and to show
 * the bot's @username. Never throws, and the answer never contains the token: only whether Telegram accepted it, the
 * bot's username, or a short reason. Gives up after 10 seconds, like a message.
 */
export const checkTelegramBotToken = async (token: string, options: TelegramOptions = {}): Promise<TelegramBotCheck> => {
  const fetchImpl = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? TELEGRAM_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token.trim()}/getMe`, { method: "GET", signal: controller.signal });
    let reply: { ok?: unknown; result?: { username?: unknown } };
    try {
      reply = (await response.json()) as typeof reply;
    } catch {
      reply = {};
    }
    if (response.ok && reply.ok === true) {
      const username = reply.result?.username;
      return typeof username === "string" && /^[A-Za-z0-9_]{1,64}$/u.test(username) ? { ok: true, username } : { ok: true };
    }
    // Telegram answers 401 for a token it does not know and 404 for one it cannot read.
    if (response.status === 401 || response.status === 404) return { ok: false, reason: "token-rejected" };
    if (response.status === 429) return { ok: false, reason: "rate-limited" };
    return { ok: false, reason: "failed" };
  } catch {
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
};

/** Whatever Telegram says back, made safe to log: printable, short, and never the token. */
const clean = (value: unknown, token: string): string => (typeof value === "string" ? value : "")
  .split(token).join("***").replace(/[^\x20-\x7e]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 120);

const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);
