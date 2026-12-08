import type { EnergyIqBillingInvoice, MetadataStore } from "@datafoundry/metadata";

import type { MailDelivery } from "../email/mail-delivery.js";
import type { BillingInvoiceDetails } from "./energy-billing.js";
import { invoicePayment } from "./energy-billing-payments.js";
import { billingPdfFileName, renderBillingInvoicesPdf } from "./energy-billing-pdf.js";

/**
 * Emailing issued invoices to tenants: each tenant gets their own invoice as a PDF, shown as from the issuer, at the
 * address on their tenant record (or the one the invoice was prepared with, if the tenant has since been removed).
 * Tenants without an email address are skipped and listed. Every attempt is remembered: emailing invoices when they
 * are issued ("auto") never sends one that has already gone out, while pressing Email ("manual") sends it again.
 *
 * Email follows the server's mail delivery exactly as scheduled reports do: in test mode the message is only saved on
 * the server, and with no email set up nothing can be sent (pressing Email says so; issuing just does not email).
 */

export type BillingEmailTrigger = "manual" | "auto";

export type BillingEmailResult = {
  mode: MailDelivery["mode"];
  sent: Array<{ invoiceId: string; number?: string; tenantName: string; to: string }>;
  noEmail: Array<{ invoiceId: string; number?: string; tenantName: string }>;
  failed: Array<{ invoiceId: string; number?: string; tenantName: string; error: string }>;
  /** Invoices skipped because they had already been emailed (emailing on issue only). */
  alreadySent: number;
};

export const emailBillingInvoices = async (input: {
  metadataStore: MetadataStore;
  projectId: string;
  invoices: readonly EnergyIqBillingInvoice[];
  delivery: MailDelivery;
  trigger: BillingEmailTrigger;
  userId?: string;
  today: string;
  now?: () => Date;
}): Promise<BillingEmailResult> => {
  const billing = input.metadataStore.energyIq.billing;
  const result: BillingEmailResult = { mode: input.delivery.mode, sent: [], noEmail: [], failed: [], alreadySent: 0 };
  const issued = input.invoices.filter((invoice) => invoice.status === "issued");
  if (input.delivery.mode === "off") {
    if (input.trigger === "manual") throw new Error("ENERGYIQ_BILLING_EMAIL_NOT_SET_UP_CONFLICT");
    return result;
  }
  const mode = input.delivery.mode;
  const now = input.now ?? (() => new Date());
  const tenants = new Map(billing.listTenants(input.projectId).map((tenant) => [tenant.id, tenant]));
  const logo = billing.getSettings(input.projectId)?.logoDataUrl;
  for (const invoice of issued) {
    const details = invoice.details as unknown as BillingInvoiceDetails;
    const tenantName = details.tenant?.name ?? "";
    const label = { invoiceId: invoice.id, ...(invoice.number ? { number: invoice.number } : {}), tenantName };
    if (input.trigger === "auto" && billing.wasInvoiceEmailed(input.projectId, invoice.id)) {
      result.alreadySent += 1;
      continue;
    }
    const tenant = tenants.get(invoice.tenantId);
    const to = tenant ? tenant.email : details.tenant?.email;
    if (!to) {
      result.noEmail.push(label);
      continue;
    }
    const record = { to, mode, trigger: input.trigger, ...(input.userId ? { userId: input.userId } : {}) } as const;
    try {
      const payment = invoicePayment(invoice, billing.listPayments(input.projectId, { invoiceId: invoice.id }), input.today);
      const pdf = await renderBillingInvoicesPdf([invoice], logo ? { logoDataUrl: logo } : {});
      const message = billingInvoiceEmail(invoice, payment.paid);
      await input.delivery.send({
        to: [to],
        fromName: message.fromName,
        subject: message.subject,
        text: message.text,
        attachments: [{ filename: billingPdfFileName({ invoice }), content: pdf, contentType: "application/pdf" }],
      });
      billing.recordInvoiceEmail(input.projectId, invoice.id, { ...record, status: "sent" }, now());
      result.sent.push({ ...label, to });
    } catch (error) {
      const code = error instanceof Error ? error.message.slice(0, 200) : "unknown";
      billing.recordInvoiceEmail(input.projectId, invoice.id, { ...record, status: "failed", error: code }, now());
      result.failed.push({ ...label, error: code });
    }
  }
  return result;
};

/** The email that carries one invoice: who it is from, the subject, and a short plain-text note. */
export const billingInvoiceEmail = (invoice: EnergyIqBillingInvoice, paid = 0): { fromName: string; subject: string; text: string } => {
  const details = invoice.details as unknown as BillingInvoiceDetails;
  const issuer = details.issuer?.name?.trim() || details.siteName || "EnergyX";
  const amount = (value: number) => `${invoice.currency} ${new Intl.NumberFormat("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
  const month = new Date(`${invoice.periodKey}-01T00:00:00Z`).toLocaleDateString("en-SG", { timeZone: "UTC", month: "long", year: "numeric" });
  const bill = details.bill;
  const owed = Math.max(0, Math.round((invoice.amount - paid) * 100) / 100);
  const lines = [
    `Dear ${details.tenant?.name ?? "tenant"},`,
    "",
    `Your electricity invoice ${invoice.number ?? ""} from ${issuer} is attached.`.replace(/\s+/gu, " "),
    "",
    ...(bill ? [`${details.tenant?.roomName ? `${details.tenant.roomName}, ` : ""}${shortDate(bill.from)} to ${longDate(bill.to)} (${bill.days} ${bill.days === 1 ? "day" : "days"})`] : []),
    `Amount: ${amount(invoice.amount)}`,
    ...(paid > 0 ? [`Paid so far: ${amount(paid)}`, `Still to pay: ${amount(owed)}`] : []),
    ...(invoice.dueDate && owed > 0 ? [`Please pay by ${longDate(invoice.dueDate)}.`] : []),
    ...(details.paymentNote ? ["", details.paymentNote] : []),
    "",
    issuer,
    ...(details.issuer?.details ? details.issuer.details.split("\n").filter(Boolean).slice(0, 6) : []),
  ];
  return {
    fromName: issuer.slice(0, 120),
    subject: `Invoice ${invoice.number ?? ""} from ${issuer}: electricity, ${month}`.replace(/\s+/gu, " "),
    text: lines.join("\n"),
  };
};

const longDate = (value: string): string =>
  new Date(`${value}T00:00:00.000Z`).toLocaleDateString("en-SG", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
const shortDate = (value: string): string =>
  new Date(`${value}T00:00:00.000Z`).toLocaleDateString("en-SG", { timeZone: "UTC", day: "numeric", month: "short" });
