import { createMetadataStore, type EnergyIqBillingInvoice, type EnergyIqBillingPayment, type MetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { billingOutstanding, invoicePayment, monthPaymentTotals, withPaymentsAndEmails } from "./energy-billing-payments.js";

const invoice = (amount: number, dueDate = "2026-12-15"): EnergyIqBillingInvoice => ({
  id: "inv", projectId: "hostel", tenantId: "t1", periodKey: "2026-11", periodFrom: "2026-11-01", periodTo: "2026-11-30", status: "issued",
  number: "SR-00001", issueDate: "2026-12-01", dueDate, currency: "SGD", amount, details: {}, createdAt: "2026-12-01T00:00:00.000Z",
});
const payment = (amount: number): EnergyIqBillingPayment => ({
  id: `p-${amount}`, projectId: "hostel", invoiceId: "inv", amount, paidOn: "2026-12-05", recordedBy: "user-1", recordedAt: "2026-12-05T00:00:00.000Z",
});

describe("tenant invoice payments", () => {
  it("is unpaid, part paid or paid, and overdue once the due date passes with something owed", () => {
    expect(invoicePayment(invoice(100.3), [], "2026-12-15")).toMatchObject({ status: "unpaid", paid: 0, outstanding: 100.3, overdue: false });
    expect(invoicePayment(invoice(100.3), [], "2026-12-16")).toMatchObject({ status: "unpaid", overdue: true });
    // Cents add up exactly: 0.1 + 0.2 is 0.3.
    expect(invoicePayment(invoice(100.3), [payment(100), payment(0.1), payment(0.2)], "2026-12-20")).toMatchObject({ status: "paid", paid: 100.3, outstanding: 0, overdue: false });
    expect(invoicePayment(invoice(100.3), [payment(50)], "2026-12-20")).toMatchObject({ status: "part_paid", paid: 50, outstanding: 50.3, overdue: true });
    // Nothing to pay (all within the free allowance) is paid.
    expect(invoicePayment(invoice(0), [], "2027-01-01")).toMatchObject({ status: "paid", overdue: false });
  });

  it("gives payment state to issued invoices only, with the latest email", () => {
    const draft = { ...invoice(10), id: "draft", status: "draft" as const };
    const views = withPaymentsAndEmails([invoice(10), draft], [payment(4)], [
      { id: "e1", projectId: "hostel", invoiceId: "inv", to: "a@example.com", status: "sent", mode: "smtp", trigger: "auto", sentAt: "2026-12-01T01:00:00.000Z" },
      { id: "e2", projectId: "hostel", invoiceId: "inv", to: "a@example.com", status: "failed", mode: "smtp", trigger: "manual", error: "SMTP_UNAVAILABLE", sentAt: "2026-12-02T01:00:00.000Z" },
    ], "2026-12-09");
    expect(views[0]).toMatchObject({ payment: { status: "part_paid", outstanding: 6 }, email: { status: "failed", error: "SMTP_UNAVAILABLE", sentCount: 1 } });
    expect(views[1]!.payment).toBeUndefined();
    expect(views[1]!.email).toBeUndefined();
    expect(monthPaymentTotals(views)).toEqual({ issued: 10, paid: 4, outstanding: 6, overdue: 0 });
  });
});

describe("what tenants still owe", () => {
  let root: string;
  let metadata: MetadataStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "energy-billing-owed-"));
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  });
  afterEach(() => {
    metadata.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("adds up unpaid issued invoices by tenant, with the overdue part and the oldest due date", () => {
    const billing = metadata.energyIq.billing;
    billing.saveSettings("hostel", { currency: "SGD", pricePerKwh: 0.3, issuerName: "Sunrise Hostel Pte Ltd", paymentTermsDays: 14 }, "user-1");
    const room = billing.saveRoom("hostel", { name: "Room A", beds: 2, meterIds: ["m-a"] });
    const aisha = billing.saveTenant("hostel", { name: "Aisha", roomId: room.id, moveIn: "2026-08-01" });
    const ben = billing.saveTenant("hostel", { name: "Ben", roomId: room.id, moveIn: "2026-08-01" });
    const issue = (periodKey: string, issueDate: string, amounts: Array<[string, number]>) => billing
      .replaceDrafts("hostel", periodKey, amounts.map(([tenantId, amount]) => ({
        tenantId, periodFrom: `${periodKey}-01`, periodTo: `${periodKey}-28`, currency: "SGD", amount,
        details: { tenant: { name: tenantId === aisha.id ? "Aisha" : "Ben", roomName: "Room A" } },
      })))
      .map((draft) => billing.issueInvoice("hostel", draft.id, "user-1", issueDate));
    const [aishaOct, benOct] = issue("2026-10", "2026-11-01", [[aisha.id, 50], [ben.id, 70]]); // due 15 Nov
    issue("2026-11", "2026-12-01", [[aisha.id, 40], [ben.id, 60]]); // due 15 Dec
    billing.recordPayment("hostel", aishaOct!.id, { amount: 50, paidOn: "2026-11-10" }, "user-1");
    billing.recordPayment("hostel", benOct!.id, { amount: 20, paidOn: "2026-11-10" }, "user-1");

    expect(billingOutstanding(metadata, "hostel", "2026-12-09")).toEqual({
      totals: [{ currency: "SGD", outstanding: 150, overdue: 50, invoices: 3 }],
      tenants: [
        { tenantId: ben.id, name: "Ben", roomName: "Room A", currency: "SGD", outstanding: 110, overdue: 50, invoices: 2, oldestDueDate: "2026-11-15" },
        { tenantId: aisha.id, name: "Aisha", roomName: "Room A", currency: "SGD", outstanding: 40, overdue: 0, invoices: 1, oldestDueDate: "2026-12-15" },
      ],
    });
    expect(billingOutstanding(metadata, "other-site", "2026-12-09")).toEqual({ totals: [], tenants: [] });
  });
});
