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

  it("is created by migrations 0061 and 0062", () => {
    expect(metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0061_energyiq_tenant_billing'").get()).toBeTruthy();
    expect(metadata.db.prepare("SELECT id FROM schema_migrations WHERE id = '0062_energyiq_billing_payments'").get()).toBeTruthy();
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
      emailOnIssue: false,
    });
    expect(billing.saveSettings("site-a", { ...SETTINGS, emailOnIssue: true }, "user-1").emailOnIssue).toBe(true);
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

  it("refuses a meter billed twice and more tenants than a room has beds", () => {
    const billing = metadata.energyIq.billing;
    const room = billing.saveRoom("site-a", { name: "Room 1", beds: 2, meterIds: ["m1"] });
    const other = billing.saveRoom("site-a", { name: "Room 2", meterIds: ["m2"] });
    // A meter measures one room or one shared area; the place being edited may keep its own.
    expect(() => billing.saveRoom("site-a", { name: "Room 3", meterIds: ["m3", "m1"] })).toThrow("ENERGYIQ_BILLING_METER_IN_USE_CONFLICT");
    expect(() => billing.saveCommonArea("site-a", { name: "Kitchen", meterIds: ["m2"], roomIds: [room.id] })).toThrow("ENERGYIQ_BILLING_METER_IN_USE_CONFLICT");
    const kitchen = billing.saveCommonArea("site-a", { name: "Kitchen", meterIds: ["k1"], roomIds: [room.id, other.id] });
    expect(() => billing.saveRoom("site-a", { name: "Room 2", meterIds: ["m2", "k1"] }, other.id)).toThrow("ENERGYIQ_BILLING_METER_IN_USE_CONFLICT");
    expect(billing.saveRoom("site-a", { name: "Room 1", beds: 2, meterIds: ["m1", "m4"] }, room.id).meterIds).toEqual(["m1", "m4"]);
    expect(billing.saveCommonArea("site-a", { name: "Kitchen", meterIds: ["k1", "k2"], roomIds: [room.id] }, kitchen.id).meterIds).toEqual(["k1", "k2"]);
    // Another site's meters are its own business.
    expect(billing.saveRoom("site-b", { name: "Room 1", meterIds: ["m1"] }).meterIds).toEqual(["m1"]);

    const aisha = billing.saveTenant("site-a", { name: "Aisha", roomId: room.id, moveIn: "2026-11-01", moveOut: "2026-11-20" });
    billing.saveTenant("site-a", { name: "Ben", roomId: room.id, moveIn: "2026-11-01" });
    expect(() => billing.saveTenant("site-a", { name: "Chen", roomId: room.id, moveIn: "2026-11-10" })).toThrow("ENERGYIQ_BILLING_ROOM_FULL_CONFLICT");
    expect(() => billing.saveTenant("site-a", { name: "Chen", roomId: room.id, moveIn: "2026-10-01", moveOut: "2026-11-05" })).toThrow("ENERGYIQ_BILLING_ROOM_FULL_CONFLICT");
    // The day one tenant leaves the next may arrive, and a stay that ended earlier is no clash.
    const chen = billing.saveTenant("site-a", { name: "Chen", roomId: room.id, moveIn: "2026-11-20" });
    expect(billing.saveTenant("site-a", { name: "Dev", roomId: room.id, moveIn: "2026-09-01", moveOut: "2026-10-31" }).name).toBe("Dev");
    // Changing a tenant does not count that tenant against themselves, but may not push the room over either.
    expect(billing.saveTenant("site-a", { ...chen, phone: "012" }, chen.id).phone).toBe("012");
    expect(() => billing.saveTenant("site-a", { ...aisha, moveOut: "2026-11-25" }, aisha.id)).toThrow("ENERGYIQ_BILLING_ROOM_FULL_CONFLICT");
    expect(() => billing.saveTenant("site-a", { ...chen, beds: 2 }, chen.id)).toThrow("ENERGYIQ_BILLING_ROOM_FULL_CONFLICT");
    // A room cannot shrink below the beds its tenants hold at once.
    expect(() => billing.saveRoom("site-a", { name: "Room 1", beds: 1, meterIds: ["m1"] }, room.id)).toThrow("ENERGYIQ_BILLING_BEDS_BELOW_TENANTS_CONFLICT");
    expect(billing.saveRoom("site-a", { name: "Room 1", beds: 3, meterIds: ["m1"] }, room.id).beds).toBe(3);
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

  it("records payments against issued invoices only, never more than is owed, and keeps them off void invoices", () => {
    const billing = metadata.energyIq.billing;
    billing.saveSettings("site-a", SETTINGS, "user-1");
    const room = billing.saveRoom("site-a", { name: "Room 1", meterIds: ["m1"] });
    const tenant = billing.saveTenant("site-a", { name: "Aisha", roomId: room.id, moveIn: "2026-11-01" });
    const [draft] = billing.replaceDrafts("site-a", "2026-11", [{ tenantId: tenant.id, periodFrom: "2026-11-01", periodTo: "2026-11-30", currency: "MYR", amount: 100.5, details: {} }]);
    expect(() => billing.recordPayment("site-a", draft!.id, { amount: 10, paidOn: "2026-12-02" }, "user-1")).toThrow("ENERGYIQ_BILLING_INVOICE_NOT_ISSUED_CONFLICT");
    const invoice = billing.issueInvoice("site-a", draft!.id, "user-1", "2026-12-01");

    const first = billing.recordPayment("site-a", invoice.id, { amount: "60.25", paidOn: "2026-12-02", method: " Bank  transfer 8812 ", note: "First part" }, "user-1");
    expect(first).toMatchObject({ invoiceId: invoice.id, amount: 60.25, paidOn: "2026-12-02", method: "Bank transfer 8812", note: "First part", recordedBy: "user-1" });
    expect(() => billing.recordPayment("site-a", invoice.id, { amount: 40.26, paidOn: "2026-12-03" }, "u")).toThrow("ENERGYIQ_BILLING_PAYMENT_OVER_OUTSTANDING_INVALID");
    expect(() => billing.recordPayment("site-a", invoice.id, { amount: 0, paidOn: "2026-12-03" }, "u")).toThrow("ENERGYIQ_BILLING_PAYMENT_AMOUNT_INVALID");
    expect(() => billing.recordPayment("site-a", invoice.id, { amount: 1.234, paidOn: "2026-12-03" }, "u")).toThrow("ENERGYIQ_BILLING_PAYMENT_AMOUNT_INVALID");
    expect(() => billing.recordPayment("site-a", invoice.id, { amount: 1, paidOn: "2026-02-30" }, "u")).toThrow("ENERGYIQ_BILLING_PAYMENT_DATE_INVALID");
    const second = billing.recordPayment("site-a", invoice.id, { amount: 40.25, paidOn: "2026-12-03" }, "user-2");
    expect(billing.listPayments("site-a", { invoiceId: invoice.id }).map((payment) => payment.amount)).toEqual([60.25, 40.25]);
    expect(billing.listPayments("site-a", { periodKey: "2026-11" })).toHaveLength(2);
    expect(billing.listPayments("site-a", { periodKey: "2026-10" })).toEqual([]);
    expect(billing.listPayments("site-b")).toEqual([]);

    // Recording a payment leaves the issued invoice exactly as it was.
    expect(billing.getInvoice("site-a", invoice.id)).toEqual(invoice);

    // An invoice with payments is not voided until they are removed.
    expect(() => billing.voidInvoice("site-a", invoice.id, "user-1")).toThrow("ENERGYIQ_BILLING_INVOICE_HAS_PAYMENTS_CONFLICT");
    expect(() => billing.deletePayment("site-b", second.id)).toThrow("ENERGYIQ_BILLING_PAYMENT_NOT_FOUND");
    expect(billing.deletePayment("site-a", second.id).id).toBe(second.id);
    billing.deletePayment("site-a", first.id);
    billing.voidInvoice("site-a", invoice.id, "user-1");
    expect(() => billing.recordPayment("site-a", invoice.id, { amount: 1, paidOn: "2026-12-03" }, "u")).toThrow("ENERGYIQ_BILLING_INVOICE_NOT_ISSUED_CONFLICT");
  });

  it("remembers which invoices were emailed", () => {
    const billing = metadata.energyIq.billing;
    billing.saveSettings("site-a", SETTINGS, "user-1");
    const room = billing.saveRoom("site-a", { name: "Room 1", meterIds: ["m1"] });
    const tenant = billing.saveTenant("site-a", { name: "Aisha", roomId: room.id, moveIn: "2026-11-01" });
    const [draft] = billing.replaceDrafts("site-a", "2026-11", [{ tenantId: tenant.id, periodFrom: "2026-11-01", periodTo: "2026-11-30", currency: "MYR", amount: 10, details: {} }]);
    expect(billing.wasInvoiceEmailed("site-a", draft!.id)).toBe(false);
    billing.recordInvoiceEmail("site-a", draft!.id, { to: "aisha@example.com", status: "failed", mode: "smtp", trigger: "auto", error: "SMTP down" });
    expect(billing.wasInvoiceEmailed("site-a", draft!.id)).toBe(false);
    billing.recordInvoiceEmail("site-a", draft!.id, { to: "aisha@example.com", status: "sent", mode: "test", trigger: "manual", userId: "user-1" });
    expect(billing.wasInvoiceEmailed("site-a", draft!.id)).toBe(true);
    expect(billing.listInvoiceEmails("site-a", { periodKey: "2026-11" }).map((email) => [email.status, email.mode, email.trigger, email.error ?? null, email.sentBy ?? null]))
      .toEqual([["failed", "smtp", "auto", "SMTP down", null], ["sent", "test", "manual", null, "user-1"]]);
    expect(billing.listInvoiceEmails("site-b")).toEqual([]);
  });
});
