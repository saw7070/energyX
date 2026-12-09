/** @vitest-environment happy-dom */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfigApiError, type TelegramBotStatusDto } from "../../../lib/config-api";
import { AdminTelegramBot } from "./admin-telegram-bot";

/** Not a real token: tests never reach Telegram. */
const TOKEN = "123456789:TEST-ONLY-NOT-A-REAL-BOT-TOKEN";

beforeEach(() => {
  vi.stubGlobal("React", React); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.innerHTML = ""; });

const status = (overrides: Partial<TelegramBotStatusDto> = {}): TelegramBotStatusDto => ({ configured: false, source: null, encryptionReady: true, ...overrides });

const render = async (client: { getTelegramBot: () => Promise<TelegramBotStatusDto>; saveTelegramBot: (token: string) => Promise<TelegramBotStatusDto>; removeTelegramBot: () => Promise<TelegramBotStatusDto> }) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<AdminTelegramBot client={client} />));
  return host;
};
const input = (host: HTMLElement) => host.querySelector('input[name="telegram-bot-token"]') as HTMLInputElement;
const type = async (host: HTMLElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input(host), value); input(host).dispatchEvent(new Event("input", { bubbles: true })); });
};
const submit = async (host: HTMLElement) => act(async () => (host.querySelector("form") as HTMLFormElement).requestSubmit());
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

describe("Admin → Telegram bot", () => {
  it("saves a pasted token, shows which bot it is, clears the box, and removes it again", async () => {
    const client = {
      getTelegramBot: vi.fn(async () => status()),
      saveTelegramBot: vi.fn(async () => status({ configured: true, source: "admin", botUsername: "energyx_alerts_bot" })),
      removeTelegramBot: vi.fn(async () => status({ configured: true, source: "server", botUsername: "energyx_server_bot" })),
    };
    const host = await render(client);
    expect(host.textContent).toContain("Telegram bot");
    expect(host.textContent).toContain("Off");
    expect(host.textContent).toContain("Not set");
    expect(host.textContent).toContain("No bot is set up, so no Telegram alerts are sent.");
    expect(host.textContent).toContain("In Telegram, message @BotFather, send /newbot, copy the token, paste it here.");
    expect(input(host).type).toBe("password");
    expect(input(host).getAttribute("autocomplete")).toBe("off");

    // Not shaped like a token: explained here, never sent.
    await type(host, "hello");
    await submit(host);
    expect(host.textContent).toContain("That does not look like a bot token.");
    expect(client.saveTelegramBot).not.toHaveBeenCalled();

    await type(host, `  ${TOKEN} `);
    await submit(host);
    expect(client.saveTelegramBot).toHaveBeenCalledWith(TOKEN);
    expect(host.textContent).toContain("On");
    expect(host.textContent).toContain("@energyx_alerts_bot");
    expect(host.textContent).toContain("Saved here");
    expect(host.textContent).toContain("Saved. Telegram alerts now come from @energyx_alerts_bot.");
    expect(input(host).value).toBe("");
    expect(host.innerHTML).not.toContain(TOKEN.split(":")[1]);
    expect(host.textContent).toContain("New bot token");

    // Removing asks first, and says what happens next.
    await act(async () => button(host, "Remove saved token")!.click());
    expect(host.textContent).toContain("Remove the token saved here?");
    expect(client.removeTelegramBot).not.toHaveBeenCalled();
    await act(async () => button(host, "Remove")!.click());
    expect(client.removeTelegramBot).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Server setting");
    expect(host.textContent).toContain("@energyx_server_bot");
    expect(host.textContent).toContain("Removed. Telegram alerts use the server setting again.");
    expect(button(host, "Remove saved token")).toBeUndefined();
  });

  it("explains in plain words when Telegram refuses the token or cannot be reached", async () => {
    const save = vi.fn<(token: string) => Promise<TelegramBotStatusDto>>()
      .mockRejectedValueOnce(new ConfigApiError("BAD_REQUEST", "ENERGYIQ_TELEGRAM_TOKEN_REJECTED", 400))
      .mockRejectedValueOnce(new ConfigApiError("PROVIDER_TEST_FAILED", "ENERGYIQ_TELEGRAM_UNREACHABLE", 502))
      .mockRejectedValueOnce(new ConfigApiError("SECRET_MASTER_KEY_REQUIRED", "ENERGYIQ_TELEGRAM_ENCRYPTION_NOT_CONFIGURED", 503));
    const host = await render({ getTelegramBot: vi.fn(async () => status()), saveTelegramBot: save, removeTelegramBot: vi.fn() });
    await type(host, TOKEN);
    await submit(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Telegram did not accept this token. Copy it again from @BotFather");
    await submit(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not reach Telegram, so nothing was saved.");
    await submit(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("encryption is not set up");
    expect(host.textContent).not.toContain("ENERGYIQ_");
  });

  it("says when the token is the server setting, and when this server cannot store one", async () => {
    const server = await render({ getTelegramBot: vi.fn(async () => status({ configured: true, source: "server", botUsername: "energyx_server_bot" })), saveTelegramBot: vi.fn(), removeTelegramBot: vi.fn() });
    expect(server.textContent).toContain("Server setting");
    expect(server.textContent).toContain("This token was set on the server.");
    expect(button(server, "Remove saved token")).toBeUndefined();
    document.body.innerHTML = "";

    const noKey = await render({ getTelegramBot: vi.fn(async () => status({ encryptionReady: false })), saveTelegramBot: vi.fn(), removeTelegramBot: vi.fn() });
    expect(noKey.textContent).toContain("Whoever runs the server needs to set SECRET_MASTER_KEY.");
    expect(input(noKey).disabled).toBe(true);
  });

  it("offers to try again when the settings cannot be loaded, and refuses kindly for anyone but a super admin", async () => {
    const getTelegramBot = vi.fn<() => Promise<TelegramBotStatusDto>>()
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockRejectedValueOnce(new ConfigApiError("FORBIDDEN", "ENERGYIQ_ADMIN_REQUIRED", 403));
    const host = await render({ getTelegramBot, saveTelegramBot: vi.fn(), removeTelegramBot: vi.fn() });
    expect(host.textContent).toContain("Could not load the Telegram bot settings.");
    await act(async () => button(host, "Try again")!.click());
    expect(host.textContent).toContain("Only EnergyX super admins can change the Telegram bot.");
  });
});
