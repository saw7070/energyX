import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMetadataStore, type MetadataStore } from "./index.js";

const SETTINGS = {
  currency: "myr",
  pricePerKwh: 0.33,
  issuerName: "Sunrise Residences Sdn Bhd",
  issuerDetails: "12 Jalan Contoh\r\n50000 Kuala Lumpur",
  invoicePrefix: "SR-",
};

describe("EnergyIQ billing store", () => {
  let root: string;
  let metadata: MetadataStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "energyiq-billing-"));
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  });
  afterEach(() => {
    metadata.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("is created by migration 0061", () => {
    expect(metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0061_energyiq_tenant_billing'").get()).toBeTruthy();
  });

  it("keeps a site's billing settings and checks them", () => {
    const billing = metadata.energyIq.billing;
    expect(billing.getSettings("site-a")).toBeUndefined();
    const saved = billing.saveSettings("site-a", { ...SETTINGS, autoIssue: true }, "user-1");
    expect(saved).toMatchObject({
      currency: "MYR", pricePerKwh: 0.33, issuerDetails: "12 Jalan Contoh\n50000 Kuala Lumpur", invoicePrefix: "SR-",
      nextInvoiceNumber: 1, paymentTermsDays: 14, monthlyDrafts: false,
      // Issuing automatically only applies to automatic monthly drafts.
      autoIssue: false,
    });
    expect(billing.saveSettings("site-a", { ...SETTINGS, monthlyDrafts: true, autoIssue: true, peakPricePerKwh: 0.5 }, "user-1"))
      .toMatchObject({ monthlyDrafts: true, autoIssue: true, peakPricePerKwh: 0.5 });
    expect(billing.listMonthlyDraftProjects()).toEqual(["site-a"]);
    expect(() => billing.saveSettings("site-a", { ...SETTINGS, currency: "dollars" }, "u")).toThrow("ENERGYIQ_BILLING_CURRENCY_INVALID");
    expect(() => billing.saveSettings("site-a", { ...SETTINGS, pricePerKwh: undefined }, "u")).toThrow("ENERGYIQ_BILLING_PRICE_REQUIRED");
    expect(() => billing.saveSettings("site-a", { ...SETTINGS, pricePerKwh: -1 }, "u")).toThrow("ENERGYIQ_BILLING_PRICE_INVALID");
    expect(() => billing.saveSettings("site-a", { ...SETTINGS, issuerName: " " }, "u")).toThrow("ENERGYIQ_BILLING_ISSUER_REQUIRED");
    expect(() => billing.saveSettings("site-a", { ...SETTINGS, logoDataUrl: "data:image/svg+xml;base64,PHN2Zz4=" }, "u")).toThrow("ENERGYIQ_BILLING_LOGO_INVALID");
    expect(billing.saveSettings("site-a", { ...SETTINGS, logoDataUrl: "data:image/png;base64,iVBORw0KGgo=" }, "u").logoDataUrl)
      .toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("keeps rooms, common areas and tenants, and refuses to remove a room still in use", () => {
    const billing = metadata.energyIq.billing;
    const room = billing.saveRoom("site-a", { name: "  Room  1 ", beds: 2, meterIds: ["m1", "m1"] });
    expect(room).toMatchObject({ name: "Room 1", beds: 2, meterIds: ["m1"] });
    const other = billing.saveRoom("site-a", { name: "Room 2", meterIds: ["m2"] });
    expect(other.beds).toBe(1);
    const area = billing.saveCommonArea("site-a", { name: "Kitchen", meterIds: ["k1"], roomIds: [room.id, other.id], split: "per_room" });
    expect(area).toMatchObject({ split: "per_room", roomIds: [room.id, other.id] });
    const tenant = billing.saveTenant("site-a", { name: "Aisha", email: "aisha@example.com", roomId: room.id, beds: 2, moveIn: "2026-11-01", allowanceKwhPerMonth: "200" });
    expect(tenant).toMatchObject({ beds: 2, allowanceKwhPerMonth: 200 });
    expect(billing.saveTenant("site-a", { ...tenant, moveOut: "2026-11-15" }, tenant.id)).toMatchObject({ id: tenant.id, moveOut: "2026-11-15" });

    expect(() => billing.saveTenant("site-a", { name: "Ben", roomId: other.id, beds: 2, moveIn: "2026-11-01" })).toThrow("ENERGYIQ_BILLING_BEDS_INVALID");
    expect(() => billing.saveTenant("site-a", { name: "Ben", roomId: "nope", moveIn: "2026-11-01" })).toThrow("ENERGYIQ_BILLING_ROOMS_INVALID");
    expect(() => billing.saveTenant("site-a", { name: "Ben", roomId: other.id, moveIn: "2026-11-10", moveOut: "2026-11-01" })).toThrow("ENERGYIQ_BILLING_MOVE_OUT_INVALID");
    expect(() => billing.saveTenant("site-a", { name: "Ben", roomId: other.id, moveIn: "2026-02-30" })).toThrow("ENERGYIQ_BILLING_MOVE_IN_INVALID");
    expect(() => billing.saveTenant("site-a", { name: "Ben", email: "not-an-email", roomId: other.id, moveIn: "2026-11-01" })).toThrow("ENERGYIQ_BILLING_EMAIL_INVALID");
    expect(() => billing.saveRoom("site-a", { name: "Room 3", meterIds: [] })).toThrow("ENERGYIQ_BILLING_METERS_REQUIRED");
    expect(() => billing.saveCommonArea("site-a", { name: "Hall", meterIds: ["h"], roomIds: ["nope"] })).toThrow("ENERGYIQ_BILLING_ROOMS_INVALID");

    expect(() => billing.deleteRoom("site-a", room.id)).toThrow("ENERGYIQ_BILLING_ROOM_IN_USE_CONFLICT");
    billing.deleteCommonArea("site-a", area.id);
    billing.deleteRoom("site-a", other.id);
    expect(billing.listRooms("site-a").map((candidate) => candidate.name)).toEqual(["Room 1"]);
    // Another site sees none of it.
    expect(billing.listRooms("site-b")).toEqual([]);
    expect(() => billing.deleteTenant("site-b", tenant.id)).toThrow("ENERGYIQ_BILLING_TENANT_NOT_FOUND");
  });

  it("replaces drafts, numbers issued invoices in turn, and keeps issued and voided ones", () => {
    const billing = metadata.energyIq.billing;
    billing.saveSettings("site-a", { ...SETTINGS, paymentTermsDays: 7 }, "user-1");
    const room = billing.saveRoom("site-a", { name: "Room 1", beds: 2, meterIds: ["m1"] });
    const a = billing.saveTenant("site-a", { name: "Aisha", roomId: room.id, moveIn: "2026-11-01" });
    const b = billing.saveTenant("site-a", { name: "Ben", roomId: room.id, moveIn: "2026-11-01" });
    const draft = (tenantId: string, amount: number) => ({ tenantId, periodFrom: "2026-11-01", periodTo: "2026-11-30", currency: "MYR", amount, details: { kwh: amount } });

    const first = billing.replaceDrafts("site-a", "2026-11", [draft(a.id, 10), draft(b.id, 20)]);
    expect(first.map((invoice) => [invoice.status, invoice.amount])).toEqual([["draft", 10], ["draft", 20]]);
    const issued = billing.issueInvoice("site-a", first[0]!.id, "user-1", "2026-12-01");
    expect(issued).toMatchObject({ status: "issued", number: "SR-00001", issueDate: "2026-12-01", dueDate: "2026-12-08", issuedBy: "user-1" });
    expect(() => billing.issueInvoice("site-a", issued.id, "user-1", "2026-12-01")).toThrow("ENERGYIQ_BILLING_INVOICE_NOT_DRAFT_CONFLICT");

    // Preparing the month again replaces only drafts; Aisha keeps her issued invoice.
    const again = billing.replaceDrafts("site-a", "2026-11", [draft(a.id, 11), draft(b.id, 21)]);
    expect(again.map((invoice) => [invoice.tenantId, invoice.status, invoice.amount])).toEqual([[a.id, "issued", 10], [b.id, "draft", 21]]);
    expect(billing.issueInvoice("site-a", again[1]!.id, "user-1", "2026-12-02").number).toBe("SR-00002");

    // Voiding keeps the invoice and its number; a draft is simply thrown away.
    billing.voidInvoice("site-a", issued.id, "user-2");
    expect(billing.getInvoice("site-a", issued.id)).toMatchObject({ status: "void", number: "SR-00001", voidedBy: "user-2" });
    const redone = billing.replaceDrafts("site-a", "2026-11", [draft(a.id, 12)]);
    const newDraft = redone.find((invoice) => invoice.status === "draft")!;
    billing.voidInvoice("site-a", newDraft.id, "user-2");
    expect(() => billing.getInvoice("site-a", newDraft.id)).toThrow("ENERGYIQ_BILLING_INVOICE_NOT_FOUND");

    // Removing a tenant removes their drafts only.
    billing.replaceDrafts("site-a", "2026-12", [draft(b.id, 5)]);
    billing.deleteTenant("site-a", b.id);
    expect(billing.listInvoices("site-a", "2026-12")).toEqual([]);
    expect(billing.listInvoices("site-a", "2026-11").map((invoice) => invoice.status)).toEqual(["void", "issued"]);

    expect(billing.findRun("site-a", "2026-11")).toBeUndefined();
    billing.recordRun("site-a", "2026-11", "prepared:2");
    expect(billing.findRun("site-a", "2026-11")).toMatchObject({ outcome: "prepared:2" });
  });
});
