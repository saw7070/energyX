import { environmentSubject } from "../deployment-environment.js";

/**
 * Sends a message to a Telegram chat through the Bot API (sendMessage). The bot's token is a server setting,
 * TELEGRAM_BOT_TOKEN, set by whoever runs the server; without it nothing is sent and `enabled` is false. The token is
 * only ever put in the request address: it is never logged, stored, or put in an error.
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
  /** Whether the server has a bot token. */
  enabled: boolean;
  send(chatId: string, text: string): Promise<void>;
};

type TelegramReply = { ok?: unknown; description?: unknown; error_code?: unknown; parameters?: { migrate_to_chat_id?: unknown } };

export const createTelegramDelivery = (
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): TelegramDelivery => {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    return {
      enabled: false,
      send: async () => {
        throw new TelegramSendError("not-configured", "ENERGYIQ_TELEGRAM_NOT_CONFIGURED");
      },
    };
  }
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
  /** Whatever Telegram says back, made safe to log: printable, short, and never the token. */
  const clean = (value: unknown): string => (typeof value === "string" ? value : "")
    .split(token).join("***").replace(/[^\x20-\x7e]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 120);
  return {
    enabled: true,
    async send(chatId, text) {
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
      const description = clean(reply.description);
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

const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);
