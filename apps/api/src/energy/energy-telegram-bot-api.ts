import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createErrorResult, createSuccessResult, type AppErrorCode } from "@datafoundry/contracts";
import type { MetadataStore, UserRecord } from "@datafoundry/metadata";

import { isPlatformSuperAdmin } from "../auth/sso-policy.js";
import { clientIpAddress } from "../client-ip.js";
import type { ConfigApiContext, ConfigApiResponse } from "../routes/types.js";
import { checkTelegramBotToken, type TelegramOptions } from "./energy-telegram-delivery.js";
import {
  removeTelegramBotToken,
  saveTelegramBotToken,
  telegramBotStatus,
  TELEGRAM_TOKEN_PATTERN,
} from "./energy-telegram-token.js";

/**
 * Admin → Telegram bot, for platform super admins only (everyone else is refused):
 *   GET    admin/telegram-bot   { configured, source: "admin" | "server" | null, botUsername?, encryptionReady }
 *   PUT    admin/telegram-bot   { token }: checks the token's form, asks Telegram whether it knows it (getMe), then
 *                               saves it encrypted and answers as GET. A token Telegram refuses is not saved.
 *   DELETE admin/telegram-bot   removes the saved token; the server setting TELEGRAM_BOT_TOKEN (if any) applies again
 * The token is never sent back, logged, or written to the audit history (which records only that it was saved or
 * removed, and the bot's name). Refusals answer a code the page explains:
 *   ENERGYIQ_TELEGRAM_TOKEN_INVALID (400)          not shaped like a bot token
 *   ENERGYIQ_TELEGRAM_TOKEN_REJECTED (400)         Telegram does not know it
 *   ENERGYIQ_TELEGRAM_RATE_LIMITED (429)           Telegram asked us to wait
 *   ENERGYIQ_TELEGRAM_UNREACHABLE (502)            Telegram did not answer within 10 seconds, or could not be reached
 *   ENERGYIQ_TELEGRAM_CHECK_FAILED (502)           Telegram answered something else
 *   ENERGYIQ_TELEGRAM_ENCRYPTION_NOT_CONFIGURED (503, code SECRET_MASTER_KEY_REQUIRED)   the server has no
 *                                                  SECRET_MASTER_KEY, so nothing can be stored encrypted
 * Returns undefined for any other path.
 */
const NO_STORE = { "Cache-Control": "private, no-store" };
const MAX_TOKEN_LENGTH = 200;

export const handleTelegramBotAdminApi = async (
  request: IncomingMessage,
  segments: string[],
  context: Required<ConfigApiContext>,
  user: UserRecord,
  helpers: { readJsonBody: (request: IncomingMessage) => Promise<unknown>; env?: Record<string, string | undefined>; telegram?: TelegramOptions },
): Promise<ConfigApiResponse | undefined> => {
  if (segments[0] !== "admin" || segments[1] !== "telegram-bot" || segments.length !== 2) return undefined;
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "PUT" && method !== "DELETE") return undefined;
  const env = helpers.env ?? process.env;
  const metadataStore = context.metadataStore;
  if (!isPlatformSuperAdmin(metadataStore, user, env)) throw new Error("ENERGYIQ_ADMIN_REQUIRED");

  if (method === "PUT") {
    const body = await helpers.readJsonBody(request);
    const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).token : undefined;
    const token = typeof raw === "string" && raw.length <= MAX_TOKEN_LENGTH ? raw.trim() : "";
    if (!TELEGRAM_TOKEN_PATTERN.test(token)) return refuse(400, "BAD_REQUEST", "ENERGYIQ_TELEGRAM_TOKEN_INVALID");
    // Checked before Telegram is asked: a token that cannot be kept is not worth checking.
    if (!metadataStore.secrets.isConfigured()) return refuse(503, "SECRET_MASTER_KEY_REQUIRED", "ENERGYIQ_TELEGRAM_ENCRYPTION_NOT_CONFIGURED");
    const check = await checkTelegramBotToken(token, helpers.telegram);
    if (!check.ok) {
      return check.reason === "token-rejected" ? refuse(400, "BAD_REQUEST", "ENERGYIQ_TELEGRAM_TOKEN_REJECTED")
        : check.reason === "rate-limited" ? refuse(429, "RATE_LIMITED", "ENERGYIQ_TELEGRAM_RATE_LIMITED")
          : check.reason === "unreachable" ? refuse(502, "PROVIDER_TEST_FAILED", "ENERGYIQ_TELEGRAM_UNREACHABLE")
            : refuse(502, "PROVIDER_TEST_FAILED", "ENERGYIQ_TELEGRAM_CHECK_FAILED");
    }
    let failure: "no-key" | "failed" | undefined;
    try {
      saveTelegramBotToken({ metadataStore, userId: user.id, token, ...(check.username ? { botUsername: check.username } : {}) });
    } catch (error) {
      failure = error instanceof Error && error.message === "SECRET_MASTER_KEY_REQUIRED" ? "no-key" : "failed";
    }
    if (failure === "no-key") return refuse(503, "SECRET_MASTER_KEY_REQUIRED", "ENERGYIQ_TELEGRAM_ENCRYPTION_NOT_CONFIGURED");
    // Whatever else went wrong, say so without passing on an error that might hold the token.
    if (failure) throw new Error("ENERGYIQ_TELEGRAM_TOKEN_SAVE_FAILED");
    audit(metadataStore, request, user, env, "energyiq.platform_telegram_bot_saved", check.username ? { botUsername: check.username } : {});
  } else if (method === "DELETE") {
    if (removeTelegramBotToken(metadataStore)) audit(metadataStore, request, user, env, "energyiq.platform_telegram_bot_removed", {});
  }
  return { status: 200, headers: NO_STORE, body: createSuccessResult(await telegramBotStatus(metadataStore, env, helpers.telegram)) };
};

const refuse = (status: number, code: AppErrorCode, message: string): ConfigApiResponse => ({ status, headers: NO_STORE, body: createErrorResult(code, message) });

const audit = (
  metadataStore: MetadataStore,
  request: IncomingMessage,
  user: UserRecord,
  env: Record<string, string | undefined>,
  eventType: string,
  metadata: Record<string, unknown>,
): void => {
  try {
    const ip = clientIpAddress(request, env);
    const userAgent = request.headers["user-agent"];
    metadataStore.authAuditEvents.append({
      id: randomUUID(),
      event_type: eventType,
      user_id: user.id,
      ...(user.email ? { email: user.email } : {}),
      ...(ip ? { ip_address: ip } : {}),
      ...(typeof userAgent === "string" ? { user_agent: userAgent.slice(0, 300) } : {}),
      metadata,
    });
  } catch {
    // The change itself is saved; a failed audit write must not undo it.
  }
};
