/** @vitest-environment happy-dom */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configApi } from "../../../lib/config-api";
import { TelegramAlertsCard } from "./telegram-alerts-card";
import type { TelegramAlertsDto } from "./telegram-alerts-model";

beforeEach(() => {
  vi.stubGlobal("React", React); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.innerHTML = ""; });

const render = async (settings: TelegramAlertsDto, test: (body: { role: string; chatId?: string }) => unknown = () => ({ sent: true })) => {
  const calls: Array<{ action: string; method: string; body?: unknown }> = [];
  let current = settings;
  vi.spyOn(configApi, "telegramAlertsRequest").mockImplementation(async (_projectId, action = "", init) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ action, method: init?.method ?? "GET", ...(body ? { body } : {}) });
    if (action === "test") return test(body as { role: string; chatId?: string }) as never;
    if (init?.method === "PUT") {
      const alerts = (body?.alertsChatId as string | null) ?? undefined;
      const operations = (body?.operationsChatId as string | null) ?? undefined;
      current = { ...current, alertsChatSet: Boolean(alerts), operationsChatSet: Boolean(operations), ...(alerts ? { alertsChatId: alerts } : {}), ...(operations ? { operationsChatId: operations } : {}) };
      if (!operations) delete current.operationsChatId;
    }
    return current as never;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<TelegramAlertsCard projectId="sktc" />));
  return { host, calls };
};

const setValue = async (host: HTMLElement, label: string, value: string) => {
  const input = host.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const click = async (host: HTMLElement, selector: string) => {
  await act(async () => (host.querySelector(selector) as HTMLButtonElement).click());
};

it("saves the two chat IDs, refuses one that is not a chat ID, and explains how to find one", async () => {
  const { host, calls } = await render({ projectId: "sktc", enabled: false, canEdit: true, alertsChatSet: false, operationsChatSet: false });
  expect(host.textContent).toContain("Telegram alerts");
  expect(host.textContent).toContain("Not set up");
  // There is no bot token yet: say so and where an administrator adds it, but let the chats be saved.
  expect(host.textContent).toContain("No Telegram bot is set up yet");
  expect(host.textContent).toContain("Admin console → Telegram bot");
  expect(host.textContent).toContain("How to find a group's chat ID");
  expect(host.textContent).toContain("add the EnergyX bot to the group");
  expect((host.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);

  await setValue(host, "Alerts chat ID", "the ops group");
  await act(async () => (host.querySelector("form") as HTMLFormElement).requestSubmit());
  expect(host.textContent).toContain("A chat ID is a number, such as -1001234567890");
  expect(calls.filter((call) => call.method === "PUT")).toEqual([]);

  await setValue(host, "Alerts chat ID", " -1001234567890 ");
  await setValue(host, "Operations chat ID", "-1009876543210");
  await act(async () => (host.querySelector("form") as HTMLFormElement).requestSubmit());
  expect(calls.filter((call) => call.method === "PUT")).toEqual([{ action: "", method: "PUT", body: { alertsChatId: "-1001234567890", operationsChatId: "-1009876543210" } }]);
  expect(host.textContent).toContain("Saved.");
  expect(host.textContent).toContain("Waiting for the Telegram bot");
  expect((host.querySelector('input[aria-label="Alerts chat ID"]') as HTMLInputElement).value).toBe("-1001234567890");
});

it("sends a test message to the chat typed, and says why one did not arrive", async () => {
  const results = [{ sent: true }, { sent: false, reason: "chat-upgraded", newChatId: "-1004001234" }, { sent: false, reason: "bot-not-in-chat" }];
  const { host, calls } = await render(
    { projectId: "sktc", enabled: true, canEdit: true, alertsChatSet: true, operationsChatSet: false, alertsChatId: "-1001234567890" },
    () => results.shift(),
  );
  expect(host.textContent).toContain("Sending to Telegram");
  await click(host, 'button[aria-label="Send a test message to the alerts chat"]');
  expect(host.textContent).toContain("Test message sent. Check the group in Telegram.");
  // An empty operations chat is tested on the alerts chat, as its messages go there.
  await click(host, 'button[aria-label="Send a test message to the operations chat"]');
  expect(host.textContent).toContain("Telegram upgraded this group, so it has a new chat ID: -1004001234. Use that one instead.");
  await setValue(host, "Operations chat ID", "-4005555");
  await click(host, 'button[aria-label="Send a test message to the operations chat"]');
  expect(host.textContent).toContain("The bot is not in that group, or was removed.");
  expect(calls.filter((call) => call.action === "test").map((call) => call.body)).toEqual([
    { role: "alerts", chatId: "-1001234567890" },
    { role: "operations", chatId: "-1001234567890" },
    { role: "operations", chatId: "-4005555" },
  ]);
});

it("shows people who may not change them only whether each chat is set", async () => {
  const { host } = await render({ projectId: "sktc", enabled: true, canEdit: false, alertsChatSet: true, operationsChatSet: false });
  expect(host.querySelector("input")).toBeNull();
  expect(host.querySelector("details")).toBeNull();
  expect(host.textContent).toContain("Alerts chat ID: Set");
  expect(host.textContent).toContain("Operations chat ID: Uses the alerts chat");
});

it("says so when the settings cannot be loaded", async () => {
  vi.spyOn(configApi, "telegramAlertsRequest").mockRejectedValue(new Error("offline"));
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => createRoot(host).render(<TelegramAlertsCard projectId="sktc" />));
  expect(host.textContent).toContain("Could not load the Telegram settings.");
});
