/** Admin → Telegram bot (platform super admins), as `GET|PUT|DELETE /api/v1/energy/admin/telegram-bot` returns it. */

/** Where the bot token in use comes from: saved in Admin → Telegram bot, or the server setting TELEGRAM_BOT_TOKEN. */
export type TelegramBotTokenSourceDto = "admin" | "server";

export type TelegramBotStatusDto = {
  /** Whether there is a bot token, so Telegram alerts can be sent. */
  configured: boolean;
  source: TelegramBotTokenSourceDto | null;
  /** The bot's Telegram username, without the @. The token itself never comes back. */
  botUsername?: string;
  /** Whether a token can be saved here: the server has SECRET_MASTER_KEY to encrypt it. */
  encryptionReady: boolean;
};
