import { createMetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureLogger, loggerConfigFromEnv } from "../observability/logger.js";
import type { ConfigApiContext } from "../routes/types.js";
import { handleEnergyApiRequest } from "./energy-api.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import { checkTelegramBotToken, createTelegramDelivery } from "./energy-telegram-delivery.js";
import { createPlatformTelegramDelivery, resetTelegramBotNames, resolveTelegramBotToken } from "./energy-telegram-token.js";
import { TUYA_OFFICE_PROJECT_ID as PROJECT, TUYA_OFFICE_WORKSPACE_ID as WORKSPACE } from "./tuya-office-project.js";

/** Not real tokens: tests never reach Telegram. */
const SAVED_TOKEN = "123456789:SAVED-IN-ADMIN-TEST-ONLY-NOT-REAL";
const SERVER_TOKEN = "987654321:SERVER-SETTING-TEST-ONLY-NOT-REAL";
const OTHER_TOKEN = "555555555:REJECTED-BY-TELEGRAM-TEST-ONLY-NOT";
const MASTER_KEY = "test-master-key-for-telegram-bot";

type Call = { status: number; body: { success?: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } } };

/**
 * A pretend Telegram: getMe knows the saved and server tokens (as @energyx_alerts_bot and @energyx_server_bot) and
 * refuses any other; sendMessage succeeds. Records the token each request used.
 */
const fakeTelegram = () => {
  const calls: Array<{ method: string; token: string }> = [];
  const fetchMock = vi.fn(async (url: string) => {
    const [, token = "", method = ""] = /\/bot([^/]+)\/(\w+)$/u.exec(String(url)) ?? [];
    calls.push({ method, token });
    if (method === "getMe") {
      const username = token === SAVED_TOKEN ? "energyx_alerts_bot" : token === SERVER_TOKEN ? "energyx_server_bot" : undefined;
      return username
        ? new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username } }), { status: 200 })
        : new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  });
  return { calls, fetch: fetchMock as unknown as typeof fetch, mock: fetchMock };
};

describe("Admin → Telegram bot", () => {
  let root: string;
  let metadata: ReturnType<typeof createMetadataStore>;
  let logLines: string[];

  let opened = false;
  const open = (masterKey?: string) => {
    if (opened) metadata.close();
    opened = true;
    metadata = createMetadataStore({ database_path: join(root, `metadata-${masterKey ? "key" : "nokey"}.sqlite`), ...(masterKey ? { secret_master_key: masterKey } : {}) });
    ensureEnergyIqBootstrap(metadata);
    for (const id of ["super", "owner", "member"]) metadata.users.createPasswordUser({ id, email: `${id}@example.test` });
    metadata.energyIq.upsertUserRole({ user_id: "super", role: "admin" });
    // A client's own administrator (owner of their Organisation) and an ordinary member: neither is a platform super admin.
    metadata.workspaceMemberships.upsertOwner({ workspace_id: WORKSPACE, user_id: "owner" });
    metadata.workspaceMemberships.upsert({ workspace_id: WORKSPACE, user_id: "member", role: "member" });
  };
  const call = async (userId: string, method: string, segments: string[], body?: unknown): Promise<Call> => {
    const stream = new PassThrough() as PassThrough & IncomingMessage;
    stream.method = method;
    stream.url = `/api/v1/energy/${segments.join("/")}`;
    stream.headers = body === undefined ? {} : { "content-type": "application/json" };
    stream.end(body === undefined ? undefined : JSON.stringify(body));
    return await handleEnergyApiRequest(stream, segments, { metadataStore: metadata, userId, workspaceId: WORKSPACE } as unknown as Required<ConfigApiContext>) as Call;
  };
  const bot = ["admin", "telegram-bot"];
  /** Every row of every table, as text: the token must never be stored readable. */
  const everyRow = () => (metadata.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
    .map(({ name }) => JSON.stringify(metadata.db.prepare(`SELECT * FROM "${name}"`).all())).join("\n");
  const auditEvents = () => metadata.authAuditEvents.list({ limit: 50 }).events;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "energy-telegram-bot-"));
    logLines = [];
    configureLogger({ level: "debug", format: "json", write: (line) => logLines.push(line) });
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    open(MASTER_KEY);
  });
  afterEach(() => {
    if (opened) metadata.close();
    opened = false;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    configureLogger(loggerConfigFromEnv());
    resetTelegramBotNames();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is for platform super admins only: a client's admin and everyone else are refused", async () => {
    const telegram = fakeTelegram();
    vi.stubGlobal("fetch", telegram.fetch);
    for (const userId of ["owner", "member"]) {
      expect((await call(userId, "GET", bot)).status).toBe(403);
      expect((await call(userId, "PUT", bot, { token: SAVED_TOKEN })).status).toBe(403);
      expect((await call(userId, "DELETE", bot)).status).toBe(403);
    }
    expect(telegram.mock).not.toHaveBeenCalled();
    expect(resolveTelegramBotToken(metadata, process.env)).toBeUndefined();
    expect((await call("super", "GET", bot)).body.data).toEqual({ configured: false, source: null, encryptionReady: true });
  });

  it("checks a pasted token with Telegram, saves it encrypted, and never gives it back", async () => {
    const telegram = fakeTelegram();
    vi.stubGlobal("fetch", telegram.fetch);
    // Not shaped like a token: refused before Telegram is asked.
    for (const token of ["", "hello", "123456:short", `abc:${"x".repeat(30)}`, 42]) {
      expect(await call("super", "PUT", bot, { token })).toMatchObject({ status: 400, body: { error: { message: "ENERGYIQ_TELEGRAM_TOKEN_INVALID" } } });
    }
    expect(telegram.mock).not.toHaveBeenCalled();
    // A token Telegram does not know is not saved.
    expect(await call("super", "PUT", bot, { token: OTHER_TOKEN })).toMatchObject({ status: 400, body: { error: { message: "ENERGYIQ_TELEGRAM_TOKEN_REJECTED" } } });
    expect(metadata.db.prepare("SELECT COUNT(*) AS n FROM encrypted_secrets").get()).toEqual({ n: 0 });

    const saved = await call("super", "PUT", bot, { token: `  ${SAVED_TOKEN}\n` });
    expect(saved).toMatchObject({ status: 200, body: { data: { configured: true, source: "admin", botUsername: "energyx_alerts_bot", encryptionReady: true } } });
    expect(telegram.calls.at(-1)).toEqual({ method: "getMe", token: SAVED_TOKEN });
    expect(JSON.stringify(saved)).not.toContain(SAVED_TOKEN);
    expect(JSON.stringify((await call("super", "GET", bot)).body)).not.toContain(SAVED_TOKEN);
    expect(metadata.db.prepare("SELECT COUNT(*) AS n FROM encrypted_secrets").get()).toEqual({ n: 1 });
    expect(resolveTelegramBotToken(metadata, process.env)).toMatchObject({ token: SAVED_TOKEN, source: "admin" });

    // Saving again replaces it rather than keeping both.
    expect((await call("super", "PUT", bot, { token: SAVED_TOKEN })).status).toBe(200);
    expect(metadata.db.prepare("SELECT COUNT(*) AS n FROM encrypted_secrets").get()).toEqual({ n: 1 });

    // Recorded in the platform audit history with the bot's name, never the token.
    const events = auditEvents().filter((event) => event.event_type === "energyiq.platform_telegram_bot_saved");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ user_id: "super", email: "super@example.test" });
    expect(JSON.parse(events[0]!.metadata_json ?? "{}")).toEqual({ botUsername: "energyx_alerts_bot" });
    const history = await call("super", "GET", ["admin", "audit"]);
    expect(JSON.stringify(history.body)).toContain("energyiq.platform_telegram_bot_saved");
    // Nowhere in the database, the logs or any answer.
    expect(everyRow()).not.toContain(SAVED_TOKEN);
    expect(everyRow()).not.toContain(SAVED_TOKEN.split(":")[1]);
    expect(logLines.join("\n")).not.toContain(SAVED_TOKEN.split(":")[1]);
  });

  it("says plainly when Telegram cannot be reached or encryption is not set up, and saves nothing", async () => {
    const offline = vi.fn(async (url: string) => { throw new Error(`getaddrinfo ENOTFOUND ${url}`); });
    vi.stubGlobal("fetch", offline);
    const unreachable = await call("super", "PUT", bot, { token: SAVED_TOKEN });
    expect(unreachable).toMatchObject({ status: 502, body: { error: { message: "ENERGYIQ_TELEGRAM_UNREACHABLE" } } });
    expect(JSON.stringify(unreachable)).not.toContain(SAVED_TOKEN);
    expect(metadata.db.prepare("SELECT COUNT(*) AS n FROM encrypted_secrets").get()).toEqual({ n: 0 });

    // Without SECRET_MASTER_KEY the token cannot be stored encrypted, so it is refused before Telegram is asked.
    open(undefined);
    const telegram = fakeTelegram();
    vi.stubGlobal("fetch", telegram.fetch);
    expect((await call("super", "GET", bot)).body.data).toEqual({ configured: false, source: null, encryptionReady: false });
    expect(await call("super", "PUT", bot, { token: SAVED_TOKEN })).toMatchObject({
      status: 503, body: { error: { code: "SECRET_MASTER_KEY_REQUIRED", message: "ENERGYIQ_TELEGRAM_ENCRYPTION_NOT_CONFIGURED" } },
    });
    expect(telegram.mock).not.toHaveBeenCalled();
    expect(metadata.db.prepare("SELECT COUNT(*) AS n FROM encrypted_secrets").get()).toEqual({ n: 0 });
    expect(auditEvents().map((event) => event.event_type)).not.toContain("energyiq.platform_telegram_bot_saved");
  });

  it("shows the server setting's bot when nothing is saved, asking Telegram once rather than on every visit", async () => {
    const telegram = fakeTelegram();
    vi.stubGlobal("fetch", telegram.fetch);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", SERVER_TOKEN);
    expect((await call("super", "GET", bot)).body.data).toEqual({ configured: true, source: "server", botUsername: "energyx_server_bot", encryptionReady: true });
    expect((await call("super", "GET", bot)).body.data).toMatchObject({ source: "server", botUsername: "energyx_server_bot" });
    expect(telegram.calls).toEqual([{ method: "getMe", token: SERVER_TOKEN }]);
    // Saved here wins over the server setting; removing it goes back to the server setting.
    expect((await call("super", "PUT", bot, { token: SAVED_TOKEN })).body.data).toMatchObject({ source: "admin", botUsername: "energyx_alerts_bot" });
    const removed = await call("super", "DELETE", bot);
    expect(removed.body.data).toEqual({ configured: true, source: "server", botUsername: "energyx_server_bot", encryptionReady: true });
    expect(metadata.db.prepare("SELECT COUNT(*) AS n FROM encrypted_secrets").get()).toEqual({ n: 0 });
    expect(auditEvents().map((event) => event.event_type)).toContain("energyiq.platform_telegram_bot_removed");
    // Removing when nothing is saved changes nothing and records nothing.
    await call("super", "DELETE", bot);
    expect(auditEvents().filter((event) => event.event_type === "energyiq.platform_telegram_bot_removed")).toHaveLength(1);
  });

  it("sends with the token saved here as soon as it is saved, and falls back to the server setting once removed, without a restart", async () => {
    const telegram = fakeTelegram();
    vi.stubGlobal("fetch", telegram.fetch);
    // Made once, as the server's alert jobs make theirs at start-up.
    const delivery = createPlatformTelegramDelivery(metadata, process.env, { fetch: telegram.fetch });
    expect(delivery.enabled).toBe(false);
    await expect(delivery.send("-100123", "hello")).rejects.toMatchObject({ reason: "not-configured" });

    await call("super", "PUT", bot, { token: SAVED_TOKEN });
    expect(delivery.enabled).toBe(true);
    await delivery.send("-100123", "hello");
    expect(telegram.calls.at(-1)).toEqual({ method: "sendMessage", token: SAVED_TOKEN });
    // The site settings now say Telegram is on, with no server setting at all.
    expect((await call("super", "GET", ["projects", PROJECT, "telegram-alerts"])).body.data).toMatchObject({ enabled: true });

    vi.stubEnv("TELEGRAM_BOT_TOKEN", SERVER_TOKEN);
    await delivery.send("-100123", "still the saved one");
    expect(telegram.calls.at(-1)).toEqual({ method: "sendMessage", token: SAVED_TOKEN });
    await call("super", "DELETE", bot);
    await delivery.send("-100123", "now the server's");
    expect(telegram.calls.at(-1)).toEqual({ method: "sendMessage", token: SERVER_TOKEN });
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    expect(delivery.enabled).toBe(false);
    expect(logLines.join("\n")).not.toContain(SAVED_TOKEN.split(":")[1]);
  });

  it("uses the server setting when a saved token can no longer be read (SECRET_MASTER_KEY changed)", async () => {
    const telegram = fakeTelegram();
    vi.stubGlobal("fetch", telegram.fetch);
    await call("super", "PUT", bot, { token: SAVED_TOKEN });
    const file = join(root, "metadata-key.sqlite");
    metadata.close();
    metadata = createMetadataStore({ database_path: file, secret_master_key: "a-different-master-key" });
    vi.stubEnv("TELEGRAM_BOT_TOKEN", SERVER_TOKEN);
    expect(resolveTelegramBotToken(metadata, process.env)).toEqual({ token: SERVER_TOKEN, source: "server" });
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    expect(resolveTelegramBotToken(metadata, process.env)).toBeUndefined();
    expect(logLines.some((line) => line.includes("saved-token-unreadable"))).toBe(true);
    expect(logLines.join("\n")).not.toContain(SAVED_TOKEN.split(":")[1]);
  });
});

describe("Telegram bot check (getMe)", () => {
  it("answers the bot's name, or why Telegram refused, without the token", async () => {
    const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    expect(await checkTelegramBotToken(SAVED_TOKEN, { fetch: reply(200, { ok: true, result: { username: "energyx_alerts_bot" } }) })).toEqual({ ok: true, username: "energyx_alerts_bot" });
    expect(await checkTelegramBotToken(SAVED_TOKEN, { fetch: reply(401, { ok: false, description: `Unauthorized ${SAVED_TOKEN}` }) })).toEqual({ ok: false, reason: "token-rejected" });
    expect(await checkTelegramBotToken(SAVED_TOKEN, { fetch: reply(404, { ok: false, description: "Not Found" }) })).toEqual({ ok: false, reason: "token-rejected" });
    expect(await checkTelegramBotToken(SAVED_TOKEN, { fetch: reply(429, { ok: false }) })).toEqual({ ok: false, reason: "rate-limited" });
    expect(await checkTelegramBotToken(SAVED_TOKEN, { fetch: reply(500, { ok: false }) })).toEqual({ ok: false, reason: "failed" });
    const hanging = (async (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as unknown as typeof fetch;
    expect(await checkTelegramBotToken(SAVED_TOKEN, { fetch: hanging, timeoutMs: 20 })).toEqual({ ok: false, reason: "unreachable" });
  });

  it("keeps the server-setting-only behaviour: the token is read from TELEGRAM_BOT_TOKEN at each use", async () => {
    const telegram = fakeTelegram();
    const env: Record<string, string | undefined> = {};
    const delivery = createTelegramDelivery(env, { fetch: telegram.fetch });
    expect(delivery.enabled).toBe(false);
    env.TELEGRAM_BOT_TOKEN = ` ${SERVER_TOKEN} `;
    expect(delivery.enabled).toBe(true);
    await delivery.send("-100123", "hello");
    expect(telegram.calls).toEqual([{ method: "sendMessage", token: SERVER_TOKEN }]);
  });
});
