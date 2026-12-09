import { createHash } from "node:crypto";
import type { MetadataStore } from "@datafoundry/metadata";

import { logger } from "../observability/logger.js";
import { checkTelegramBotToken, createTelegramDelivery, type TelegramDelivery, type TelegramOptions } from "./energy-telegram-delivery.js";

/**
 * The Telegram bot token for the whole server. A platform super admin can paste it in Admin → Telegram bot (so it can
 * be set from a phone); it is kept encrypted in the secret store (AES-256-GCM under SECRET_MASTER_KEY), as the live
 * meter connections' and single sign-on secrets are. The token saved there wins; without one the server setting
 * TELEGRAM_BOT_TOKEN is used; without either Telegram is off.
 *
 * The token is looked up whenever a message is about to be sent (or `enabled` is checked), so saving or removing it
 * takes effect at the next check, without restarting the API. It never leaves the server: no answer, log line, error
 * or audit record contains it.
 */
const SECRET_SCOPE = "energyx-platform";
const SECRET_OWNER_KIND = "platform-telegram-bot";
const SECRET_OWNER_ID = "bot-token";
const SECRET_LOCATION = { workspace_id: SECRET_SCOPE, owner_kind: SECRET_OWNER_KIND, owner_id: SECRET_OWNER_ID };

/** A bot token as @BotFather gives it: the bot's number, a colon, then letters, digits, "_" and "-". */
export const TELEGRAM_TOKEN_PATTERN = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/u;

export type TelegramTokenSource = "admin" | "server";

const log = logger.child({ component: "telegram-token" });

type Saved = { token: string; botUsername?: string };

/** The token saved in Admin → Telegram bot, decrypted, with the bot's @username from when it was saved. */
const readSaved = (metadataStore: MetadataStore): Saved | undefined => {
  const [latest] = metadataStore.secrets.listByOwner(SECRET_LOCATION);
  if (!latest || !metadataStore.secrets.isConfigured()) return undefined;
  const cached = savedCache.get(metadataStore);
  if (cached && cached.ref === latest.ref && cached.updatedAt === latest.updated_at) return cached.saved;
  let saved: Saved | undefined;
  try {
    const value = metadataStore.secrets.get({ ref: latest.ref, workspace_id: SECRET_SCOPE, user_id: latest.user_id });
    const token = typeof value.token === "string" ? value.token.trim() : "";
    saved = token ? { token, ...(typeof value.botUsername === "string" && value.botUsername ? { botUsername: value.botUsername } : {}) } : undefined;
  } catch {
    // Most likely SECRET_MASTER_KEY changed since it was saved. Said once per saved token, never with the token.
    log.warn("saved-token-unreadable");
    saved = undefined;
  }
  savedCache.set(metadataStore, { ref: latest.ref, updatedAt: latest.updated_at, saved });
  return saved;
};
/** The last token decrypted, until another is saved (each check otherwise decrypts it again). */
const savedCache = new WeakMap<MetadataStore, { ref: string; updatedAt: string; saved: Saved | undefined }>();

/** The token to send with right now, and where it came from: saved here first, else the server setting. */
export const resolveTelegramBotToken = (
  metadataStore: MetadataStore | undefined,
  env: Record<string, string | undefined> = process.env,
): { token: string; source: TelegramTokenSource; botUsername?: string } | undefined => {
  let saved: Saved | undefined;
  try {
    saved = metadataStore ? readSaved(metadataStore) : undefined;
  } catch {
    saved = undefined;
  }
  if (saved) return { token: saved.token, source: "admin", ...(saved.botUsername ? { botUsername: saved.botUsername } : {}) };
  const fromEnv = env.TELEGRAM_BOT_TOKEN?.trim();
  return fromEnv ? { token: fromEnv, source: "server" } : undefined;
};

/** Telegram as the server sends with it: the token is looked up at every message, so changes apply at once. */
export const createPlatformTelegramDelivery = (
  metadataStore: MetadataStore,
  env: Record<string, string | undefined> = process.env,
  options: TelegramOptions = {},
): TelegramDelivery => createTelegramDelivery(env, { ...options, token: () => resolveTelegramBotToken(metadataStore, env)?.token });

export type TelegramBotStatus = {
  configured: boolean;
  source: TelegramTokenSource | null;
  botUsername?: string;
  /** Whether a token can be saved here: the server has SECRET_MASTER_KEY. */
  encryptionReady: boolean;
};

/**
 * What Admin → Telegram bot shows. A saved token's bot name was kept when it was saved; the server setting's is asked
 * of Telegram (getMe) and remembered for a while, so opening the page does not call Telegram every time.
 */
export const telegramBotStatus = async (
  metadataStore: MetadataStore,
  env: Record<string, string | undefined> = process.env,
  options: TelegramOptions = {},
): Promise<TelegramBotStatus> => {
  const resolved = resolveTelegramBotToken(metadataStore, env);
  const encryptionReady = metadataStore.secrets.isConfigured();
  if (!resolved) return { configured: false, source: null, encryptionReady };
  const botUsername = resolved.botUsername ?? await serverBotUsername(resolved.token, options);
  return { configured: true, source: resolved.source, ...(botUsername ? { botUsername } : {}), encryptionReady };
};

const NAME_KEEP_MS = 6 * 3_600_000;
const NAME_RETRY_MS = 5 * 60_000;
/** Bot names by a hash of their token (never the token itself), with when to ask again. */
const botNames = new Map<string, { username?: string; until: number }>();

const serverBotUsername = async (token: string, options: TelegramOptions): Promise<string | undefined> => {
  const key = createHash("sha256").update(token).digest("hex");
  const known = botNames.get(key);
  if (known && known.until > Date.now()) return known.username;
  const check = await checkTelegramBotToken(token, options);
  const username = check.ok ? check.username : undefined;
  botNames.set(key, { ...(username ? { username } : {}), until: Date.now() + (check.ok ? NAME_KEEP_MS : NAME_RETRY_MS) });
  return username;
};

/** Tests only: forget the bot names asked of Telegram. */
export const resetTelegramBotNames = (): void => {
  botNames.clear();
};

/**
 * Saves a token (already checked with Telegram) encrypted, replacing any saved before, in one transaction. Throws
 * SECRET_MASTER_KEY_REQUIRED when the server cannot encrypt it.
 */
export const saveTelegramBotToken = (input: { metadataStore: MetadataStore; userId: string; token: string; botUsername?: string }): void => {
  const { metadataStore } = input;
  if (!metadataStore.secrets.isConfigured()) throw new Error("SECRET_MASTER_KEY_REQUIRED");
  const earlier = metadataStore.secrets.listByOwner(SECRET_LOCATION);
  metadataStore.db.exec("BEGIN IMMEDIATE");
  try {
    metadataStore.secrets.put({
      workspace_id: SECRET_SCOPE,
      user_id: input.userId,
      owner_kind: SECRET_OWNER_KIND,
      owner_id: SECRET_OWNER_ID,
      value: { token: input.token.trim(), ...(input.botUsername ? { botUsername: input.botUsername } : {}) },
    });
    for (const secret of earlier) metadataStore.secrets.delete({ ref: secret.ref, workspace_id: SECRET_SCOPE, user_id: secret.user_id });
    metadataStore.db.exec("COMMIT");
  } catch (error) {
    metadataStore.db.exec("ROLLBACK");
    throw error;
  }
};

/** Removes the saved token; the server setting (if any) is used again. Answers whether there was one. */
export const removeTelegramBotToken = (metadataStore: MetadataStore): boolean => {
  const saved = metadataStore.secrets.listByOwner(SECRET_LOCATION);
  for (const secret of saved) metadataStore.secrets.delete({ ref: secret.ref, workspace_id: SECRET_SCOPE, user_id: secret.user_id });
  return saved.length > 0;
};
