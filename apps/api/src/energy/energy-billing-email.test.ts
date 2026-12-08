import { createMetadataStore, type MetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MailDelivery, MailMessage } from "../email/mail-delivery.js";
import type { BillingInvoiceDetails } from "./energy-billing.js";
import { billingInvoiceEmail, emailBillingInvoices } from "./energy-billing-email.js";

const SITE = "hostel";
const TODAY = "2026-12-09";

/** A made-up hostel: one room, two tenants (one without an email address), November issued. */
const details = (name: string, email?: string): BillingInvoiceDetails => ({
  siteName: "Sunrise Hostel",
  issuer: { name: "Sunrise Hostel Pte Ltd", details: "1 Example Road\nSingapore 000001" },
  tenant: { name, ...(email ? { email } : {}), roomName: "Room A", beds: 1 },
  bill: {
    tenantId: name, tenantName: name, roomId: "room", from: "2026-11-01", to: "2026-11-30", days: 30, finalBill: false,
    roomKwh: { peak: 0, offPeak: 100 }, commonAreas: [], allowanceKwh: 0, chargeableKwh: { peak: 0, offPeak: 100 },
    rate: { kind: "flat", pricePerKwh: 0.3 }, peakAmount: 0, offPeakAmount: 30, amount: 30,
  },
  peakWindows: [],
  readingIssues: [],
  paymentNote: "Please pay by bank transfer, quoting the invoice number.",
});

const fakeDelivery = (mode: MailDelivery["mode"] = "smtp", fail?: (message: MailMessage) => boolean) => {
  const sent: MailMessage[] = [];
  const delivery: MailDelivery = {
    mode,
    send: async (message) => {
      if (fail?.(message)) throw new Error("SMTP_UNAVAILABLE");
      sent.push(message);
    },
  };
  return { delivery, sent };
};

describe("emailing tenant invoices", () => {
  let root: string;
  let metadata: MetadataStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "energy-billing-email-"));
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  });
  afterEach(() => {
    metadata.close();
    rmSync(root, { recursive: true, force: true });
  });

  const issueNovember = () => {
    const billing = metadata.energyIq.billing;
    billing.saveSettings(SITE, { currency: "SGD", pricePerKwh: 0.3, issuerName: "Sunrise Hostel Pte Ltd", invoicePrefix: "SR-" }, "user-1");
    const room = billing.saveRoom(SITE, { name: "Room A", beds: 2, meterIds: ["m-a"] });
    const aisha = billing.saveTenant(SITE, { name: "Aisha", email: "aisha@example.com", roomId: room.id, moveIn: "2026-08-01" });
    const ben = billing.saveTenant(SITE, { name: "Ben", roomId: room.id, moveIn: "2026-08-01" });
    const drafts = billing.replaceDrafts(SITE, "2026-11", [aisha, ben].map((tenant) => ({
      tenantId: tenant.id, periodFrom: "2026-11-01", periodTo: "2026-11-30", currency: "SGD", amount: 30,
      details: details(tenant.name, tenant.email) as unknown as Record<string, unknown>,
    })));
    return { aisha, ben, invoices: drafts.map((draft) => billing.issueInvoice(SITE, draft.id, "user-1", "2026-12-01")) };
  };

  it("sends each tenant with an address their own invoice as a PDF, from the issuer, and lists those without one", async () => {
    const { invoices } = issueNovember();
    const { delivery, sent } = fakeDelivery();
    const result = await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery, trigger: "manual", userId: "user-1", today: TODAY });
    expect(result).toEqual({
      mode: "smtp",
      sent: [{ invoiceId: invoices[0]!.id, number: "SR-00001", tenantName: "Aisha", to: "aisha@example.com" }],
      noEmail: [{ invoiceId: invoices[1]!.id, number: "SR-00002", tenantName: "Ben" }],
      failed: [],
      alreadySent: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ["aisha@example.com"], fromName: "Sunrise Hostel Pte Ltd", subject: "Invoice SR-00001 from Sunrise Hostel Pte Ltd: electricity, November 2026" });
    expect(sent[0]!.attachments?.[0]).toMatchObject({ filename: "Invoice-SR-00001.pdf", contentType: "application/pdf" });
    expect(sent[0]!.attachments![0]!.content.subarray(0, 5).toString()).toBe("%PDF-");
    expect(metadata.energyIq.billing.listInvoiceEmails(SITE).map((email) => [email.to, email.status, email.mode, email.trigger, email.sentBy])).toEqual([
      ["aisha@example.com", "sent", "smtp", "manual", "user-1"],
    ]);
  });

  it("never emails an invoice twice when emailing on issue, but sends it again on request", async () => {
    const { invoices } = issueNovember();
    const { delivery, sent } = fakeDelivery();
    await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery, trigger: "auto", today: TODAY });
    const second = await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery, trigger: "auto", today: TODAY });
    expect([second.sent.length, second.alreadySent, sent.length]).toEqual([0, 1, 1]);
    const manual = await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices: [invoices[0]!], delivery, trigger: "manual", today: TODAY });
    expect([manual.sent.length, sent.length]).toEqual([1, 2]);
  });

  it("uses the tenant's current address, records a failed send, and skips drafts and void invoices", async () => {
    const { aisha, invoices } = issueNovember();
    const billing = metadata.energyIq.billing;
    billing.saveTenant(SITE, { ...aisha, email: "aisha.new@example.com" }, aisha.id);
    const { delivery, sent } = fakeDelivery("smtp", () => true);
    const failed = await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery, trigger: "auto", today: TODAY });
    expect(failed.failed).toEqual([{ invoiceId: invoices[0]!.id, number: "SR-00001", tenantName: "Aisha", error: "SMTP_UNAVAILABLE" }]);
    expect(sent).toEqual([]);
    expect(billing.listInvoiceEmails(SITE).map((email) => [email.to, email.status, email.error])).toEqual([["aisha.new@example.com", "failed", "SMTP_UNAVAILABLE"]]);
    // A failed attempt does not count as sent, so emailing on issue would still try it.
    expect(billing.wasInvoiceEmailed(SITE, invoices[0]!.id)).toBe(false);

    billing.voidInvoice(SITE, invoices[0]!.id, "user-1");
    const ok = fakeDelivery();
    const none = await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices: [billing.getInvoice(SITE, invoices[0]!.id)], delivery: ok.delivery, trigger: "manual", today: TODAY });
    expect([none.sent.length, none.noEmail.length, ok.sent.length]).toEqual([0, 0, 0]);
  });

  it("follows the server's mail settings: test mode is recorded as such, and with no email nothing is sent", async () => {
    const { invoices } = issueNovember();
    const test = fakeDelivery("test");
    expect((await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery: test.delivery, trigger: "manual", today: TODAY })).mode).toBe("test");
    expect(metadata.energyIq.billing.listInvoiceEmails(SITE)[0]).toMatchObject({ status: "sent", mode: "test" });

    const off = fakeDelivery("off");
    await expect(emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery: off.delivery, trigger: "manual", today: TODAY }))
      .rejects.toThrow("ENERGYIQ_BILLING_EMAIL_NOT_SET_UP_CONFLICT");
    expect(await emailBillingInvoices({ metadataStore: metadata, projectId: SITE, invoices, delivery: off.delivery, trigger: "auto", today: TODAY }))
      .toEqual({ mode: "off", sent: [], noEmail: [], failed: [], alreadySent: 0 });
  });

  it("writes a short note with the amount, what is still owed and when it is due", () => {
    const { invoices } = issueNovember();
    const email = billingInvoiceEmail(invoices[0]!, 10);
    expect(email.text.split("\n")).toEqual([
      "Dear Aisha,",
      "",
      "Your electricity invoice SR-00001 from Sunrise Hostel Pte Ltd is attached.",
      "",
      "Room A, 1 Nov to 30 Nov 2026 (30 days)",
      "Amount: SGD 30.00",
      "Paid so far: SGD 10.00",
      "Still to pay: SGD 20.00",
      "Please pay by 15 Dec 2026.",
      "",
      "Please pay by bank transfer, quoting the invoice number.",
      "",
      "Sunrise Hostel Pte Ltd",
      "1 Example Road",
      "Singapore 000001",
    ]);
    expect(billingInvoiceEmail(invoices[0]!, 30).text).not.toContain("Please pay by 15 Dec");
  });
});
