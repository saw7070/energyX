import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createMetadataStore, EnergyIqTelegramStore, normalizeTelegramChatId } from "./index.js";

const withMetadata = (run: (metadata: ReturnType<typeof createMetadataStore>, store: EnergyIqTelegramStore) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "metadata-telegram-"));
  const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite"), secret_master_key: "telegram-store-master-key" });
  try {
    run(metadata, new EnergyIqTelegramStore(metadata.db));
  } finally {
    metadata.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

describe("Telegram alerts store", () => {
  it("keeps each site's two chats with its targets, checks them, and leaves the other targets alone", () => {
    withMetadata((metadata, store) => {
      expect(metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0063_energyiq_telegram_alerts'").get()).toBeDefined();
      expect(store.getChats("site-a")).toEqual({ projectId: "site-a" });
      expect(store.chatFor("site-a", "alerts")).toBeUndefined();

      metadata.energyIq.targets.setTargets("site-a", { budget: { monthlyAmount: 2000, currency: "SGD" }, alertEmails: ["ops@example.test"] }, "manager");
      expect(store.setChats("site-a", { alertsChatId: " -1001234567890 " }, "manager")).toEqual({ projectId: "site-a", alertsChatId: "-1001234567890" });
      // The operations chat falls back to the alerts chat until it has its own.
      expect(store.chatFor("site-a", "operations")).toBe("-1001234567890");
      store.setChats("site-a", { operationsChatId: -1009876543210 }, "manager");
      expect(store.chatFor("site-a", "operations")).toBe("-1009876543210");
      expect(store.chatFor("site-a", "alerts")).toBe("-1001234567890");

      // Saving the budget keeps the chats, and saving the chats keeps the budget and recipients.
      metadata.energyIq.targets.setTargets("site-a", { budget: { monthlyAmount: 2500, currency: "SGD" } }, "manager");
      expect(store.getChats("site-a")).toMatchObject({ alertsChatId: "-1001234567890", operationsChatId: "-1009876543210" });
      expect(metadata.energyIq.targets.getTargets("site-a")).toMatchObject({ budget: { monthlyAmount: 2500 }, alertEmails: ["ops@example.test"] });

      // A site with only chats still reads the default targets.
      store.setChats("site-b", { alertsChatId: "@energyx_alerts" }, "manager");
      expect(metadata.energyIq.targets.getTargets("site-b")).toMatchObject({ overnight: { enabled: true }, peak: { enabled: true } });

      expect(() => store.setChats("site-a", { alertsChatId: "my group" }, "manager")).toThrow("ENERGYIQ_TELEGRAM_CHAT_ID_INVALID");
      expect(() => normalizeTelegramChatId({})).toThrow("ENERGYIQ_TELEGRAM_CHAT_ID_INVALID");
      expect(() => normalizeTelegramChatId("@abc")).toThrow("ENERGYIQ_TELEGRAM_CHAT_ID_INVALID");
      store.setChats("site-a", { operationsChatId: "", alertsChatId: null }, "manager");
      expect(store.getChats("site-a")).toEqual({ projectId: "site-a" });
    });
  });

  it("writes each message once, hands back what is still to send, and gives up after too many tries", () => {
    withMetadata((_metadata, store) => {
      const now = new Date("2026-12-09T02:00:00.000Z");
      expect(store.enqueue({ projectId: "site-a", key: "target:budget:2026-12:over", role: "alerts", text: "Over budget", now })).toBe(true);
      expect(store.enqueue({ projectId: "site-a", key: "target:budget:2026-12:over", role: "alerts", text: "Over budget", now })).toBe(false);
      store.enqueue({ projectId: "site-a", key: "meter-offline:abc", role: "operations", text: "Gateway down", now: new Date(now.getTime() + 1000) });
      expect(store.pending("site-a", "2026-12-08T00:00:00.000Z", 3).map((message) => [message.key, message.role])).toEqual([
        ["target:budget:2026-12:over", "alerts"],
        ["meter-offline:abc", "operations"],
      ]);
      store.markSent("site-a", "target:budget:2026-12:over", now);
      for (let attempt = 0; attempt < 3; attempt += 1) store.markFailed("site-a", "meter-offline:abc", "ENERGYIQ_TELEGRAM_SEND_FAILED:400:Bad Request: chat not found", now);
      expect(store.pending("site-a", "2026-12-08T00:00:00.000Z", 3)).toEqual([]);
      expect(store.get("site-a", "meter-offline:abc")).toMatchObject({ attempts: 3, lastError: expect.stringContaining("chat not found") });
      expect(store.get("site-a", "target:budget:2026-12:over")).toMatchObject({ attempts: 1, sentAt: now.toISOString() });
      // Old rows are cleared after a month.
      store.prune("site-a", new Date(now.getTime() + 31 * 24 * 3_600_000));
      expect(store.list("site-a")).toEqual([]);
    });
  });

  it("remembers the meters the live offline watch reported until they are cleared", () => {
    withMetadata((_metadata, store) => {
      const now = new Date("2026-12-09T02:00:00.000Z");
      store.recordLiveOffline("site-a", [{ meterPointId: "m1", meterName: "Lift lobby", offlineSince: "2026-12-09T01:15:00.000Z" }], now);
      store.recordLiveOffline("site-a", [{ meterPointId: "m1", meterName: "Lift lobby", offlineSince: "2026-12-09T01:45:00.000Z" }], now);
      expect(store.listLiveOffline("site-a")).toEqual([{ projectId: "site-a", meterPointId: "m1", meterName: "Lift lobby", offlineSince: "2026-12-09T01:45:00.000Z", notifiedAt: now.toISOString() }]);
      store.clearLiveOffline("site-a", ["m1"]);
      expect(store.listLiveOffline("site-a")).toEqual([]);
    });
  });
});
