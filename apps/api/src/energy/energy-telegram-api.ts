import type { IncomingMessage } from "node:http";
import { createSuccessResult } from "@datafoundry/contracts";
import { EnergyIqTelegramStore, normalizeTelegramChatId, type UserRecord } from "@datafoundry/metadata";

import { loadPasswordAuthConfig } from "../auth/config.js";
import type { ConfigApiContext, ConfigApiResponse } from "../routes/types.js";
import { can, resolveEnergyPermissions } from "./energy-permissions.js";
import { resolveEnergyProjectCapabilities } from "./energy-project-capabilities.js";
import { TelegramSendError, type TelegramDelivery } from "./energy-telegram-delivery.js";
import { openInEnergyX, sendFollowingUpgrade } from "./energy-telegram-outbox.js";
import { createPlatformTelegramDelivery } from "./energy-telegram-token.js";

/**
 * A site's Telegram alerts, on its "Budget & carbon" settings beside the alert emails:
 *   GET  projects/:id/telegram-alerts        whether the server can send (it has a bot token: Admin → Telegram bot,
 *                                            or the server setting), and the site's alerts chat and operations chat
 *                                            (their IDs only for people who may change them)
 *   PUT  projects/:id/telegram-alerts        change them: { alertsChatId?, operationsChatId? }, empty or null clears one
 *   POST projects/:id/telegram-alerts/test   send a test message: { role: "alerts" | "operations", chatId? }, to the
 *                                            chat ID given (so it can be checked before saving) or the saved one
 * Changing and testing is for the people who may change the site's alerts (allowed to change hours and rates), as for
 * the alert emails. A test answers { sent } and, when it was not sent, a reason the page explains.
 * Returns undefined for any other path.
 */
const NO_STORE = { "Cache-Control": "private, no-store" };

export const handleTelegramAlertsApi = async (
  request: IncomingMessage,
  segments: string[],
  context: Required<ConfigApiContext>,
  user: UserRecord,
  helpers: { readJsonBody: (request: IncomingMessage) => Promise<unknown>; telegram?: TelegramDelivery },
): Promise<ConfigApiResponse | undefined> => {
  if (segments[0] !== "projects" || segments[2] !== "telegram-alerts") return undefined;
  const method = request.method ?? "GET";
  const test = segments.length === 4 && segments[3] === "test";
  if (!(segments.length === 3 && (method === "GET" || method === "PUT")) && !(test && method === "POST")) return undefined;
  const metadataStore = context.metadataStore;
  const projectId = decodeURIComponent(segments[1] ?? "");
  const project = metadataStore.energyIq.getProject(projectId);
  if (project.workspace_id !== context.workspaceId) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
  const capabilities = resolveEnergyProjectCapabilities({ metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId });
  if (!capabilities.readProjectInformation) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
  const canEdit = can(resolveEnergyPermissions(metadataStore, user, context.workspaceId), "hours_rate", "write");
  const store = new EnergyIqTelegramStore(metadataStore.db);
  const telegram = helpers.telegram ?? createPlatformTelegramDelivery(metadataStore);
  const body = method === "GET" ? {} : asRecord(await helpers.readJsonBody(request));

  if (test) {
    if (!canEdit) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
    const role = body.role === "operations" ? "operations" : "alerts";
    const typed = normalizeTelegramChatId(body.chatId);
    const chatId = typed ?? store.chatFor(projectId, role);
    if (!chatId) throw new Error("ENERGYIQ_TELEGRAM_CHAT_ID_REQUIRED");
    if (!telegram.enabled) return ok({ sent: false, reason: "not-configured" });
    const link = openInEnergyX(loadPasswordAuthConfig(process.env).publicBaseUrl, "/energyiq/portfolio", { projectId });
    const text = [
      `${project.name}: test message from EnergyX`,
      role === "operations"
        ? "This chat will get a message when meters or their gateway stop sending readings or go offline, and when they are back, so someone can check on site."
        : "This chat will get this site's alerts: budget, overnight use, peak demand, meters and unusual use.",
      link,
    ].filter(Boolean).join("\n\n");
    try {
      // A saved chat whose group was upgraded is moved to its new ID; a typed one is left for the person to change.
      if (typed) await telegram.send(typed, text);
      else await sendFollowingUpgrade({ store, projectId, telegram, chatId, text, now: new Date() });
      return ok({ sent: true });
    } catch (error) {
      if (!(error instanceof TelegramSendError)) throw error;
      return ok({ sent: false, reason: error.reason, ...(error.newChatId ? { newChatId: error.newChatId } : {}) });
    }
  }

  if (method === "PUT") {
    if (!canEdit) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
    // Nothing to change is a mistake, not a save: it would only rewrite who changed the site's settings last.
    if (body.alertsChatId === undefined && body.operationsChatId === undefined) throw new Error("ENERGYIQ_TELEGRAM_SETTINGS_INVALID");
    store.setChats(projectId, {
      ...(body.alertsChatId !== undefined ? { alertsChatId: body.alertsChatId } : {}),
      ...(body.operationsChatId !== undefined ? { operationsChatId: body.operationsChatId } : {}),
    }, user.id);
  }
  const chats = store.getChats(projectId);
  return ok({
    projectId,
    enabled: telegram.enabled,
    canEdit,
    alertsChatSet: Boolean(chats.alertsChatId),
    operationsChatSet: Boolean(chats.operationsChatId),
    // The IDs only for the people who may change them, as with the extra alert addresses.
    ...(canEdit && chats.alertsChatId ? { alertsChatId: chats.alertsChatId } : {}),
    ...(canEdit && chats.operationsChatId ? { operationsChatId: chats.operationsChatId } : {}),
  });
};

const ok = (data: Record<string, unknown>): ConfigApiResponse => ({ status: 200, headers: NO_STORE, body: createSuccessResult(data) });

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
