import type { IncomingMessage } from "node:http";
import { createSuccessResult } from "@datafoundry/contracts";
import type { MetadataStore, UserRecord } from "@datafoundry/metadata";

import { createMailDelivery } from "../email/mail-delivery.js";
import type { ConfigApiContext, ConfigApiResponse } from "../routes/types.js";
import {
  billingDefaults,
  billingMonth,
  calculateBillingMonth,
  issueBillingInvoices,
  loadBillingSetup,
  prepareBillingMonth,
  siteHolidaysOffPeak,
  siteToday,
  sitePeakWindows,
} from "./energy-billing.js";
import { emailBillingInvoices } from "./energy-billing-email.js";
import { billingInvoiceViews, billingOutstanding, monthPaymentTotals, withPaymentsAndEmails } from "./energy-billing-payments.js";
import { billingPdfFileName, renderBillingInvoicesPdf } from "./energy-billing-pdf.js";
import { resolveEnergyProjectCapabilities } from "./energy-project-capabilities.js";

/**
 * Tenant billing for a site (Facility → Billing). Tenants' names and contact details are personal data, so only
 * people who may change the site's Facility page see or change any of it.
 *   GET    projects/:id/billing                         settings (or defaults), rooms, common areas, tenants, months
 *   PUT    projects/:id/billing/settings                save the settings
 *   POST   projects/:id/billing/rooms|common-areas|tenants           add one
 *   PUT    projects/:id/billing/rooms|common-areas|tenants/:itemId   change one
 *   DELETE projects/:id/billing/rooms|common-areas|tenants/:itemId   remove one
 *   GET    projects/:id/billing/months/:month           the month worked out from the readings, and its invoices
 *   POST   projects/:id/billing/months/:month/prepare   save the month's bills as draft invoices
 *   POST   projects/:id/billing/months/:month/issue     issue its drafts ({ invoiceIds? }); emails them too when the
 *                                                       settings ask for it
 *   POST   projects/:id/billing/months/:month/email     email every issued invoice of the month to its tenant
 *   GET    projects/:id/billing/months/:month/pdf       its issued invoices in one PDF (drafts with ?drafts=1)
 *   GET    projects/:id/billing/invoices/:invoiceId/pdf one invoice as a PDF
 *   POST   projects/:id/billing/invoices/:invoiceId/email  email one issued invoice to its tenant (again)
 *   POST   projects/:id/billing/invoices/:invoiceId/void   void an issued invoice, or throw a draft away
 *   POST   projects/:id/billing/invoices/:invoiceId/payments             record a payment ({ amount, paidOn, method?, note? })
 *   DELETE projects/:id/billing/invoices/:invoiceId/payments/:paymentId  remove a payment recorded by mistake
 * Invoices come back with what has been paid on each and when each was emailed. Returns undefined for any other path.
 */
const NO_STORE = { "Cache-Control": "private, no-store" };
const LIST_KINDS = { rooms: "Room", "common-areas": "CommonArea", tenants: "Tenant" } as const;

export const handleBillingApi = async (
  request: IncomingMessage,
  segments: string[],
  context: Required<ConfigApiContext>,
  user: UserRecord,
  helpers: { readJsonBody: (request: IncomingMessage) => Promise<unknown> },
): Promise<ConfigApiResponse | undefined> => {
  if (segments[0] !== "projects" || segments[2] !== "billing") return undefined;
  const method = request.method ?? "GET";
  const metadataStore = context.metadataStore;
  const projectId = decodeURIComponent(segments[1] ?? "");
  const project = metadataStore.energyIq.getProject(projectId);
  if (project.workspace_id !== context.workspaceId) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
  const capabilities = resolveEnergyProjectCapabilities({ metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId });
  if (!capabilities.editConfiguration) throw new Error("ENERGYIQ_BILLING_FORBIDDEN");
  const billing = metadataStore.energyIq.billing;
  const today = siteToday(project.timezone);
  const rest = segments.slice(3);
  const body = async () => asRecord(await helpers.readJsonBody(request));
  const json = (value: unknown): ConfigApiResponse => ({ status: 200, headers: NO_STORE, body: createSuccessResult(value) });
  const overview = () => json(billingOverview(metadataStore, projectId, today));

  if (rest.length === 0 && method === "GET") return overview();

  if (rest.length === 1 && rest[0] === "settings" && method === "PUT") {
    billing.saveSettings(projectId, await body(), user.id);
    return overview();
  }

  const kind = rest[0] as keyof typeof LIST_KINDS | undefined;
  if (kind && kind in LIST_KINDS && (rest.length === 1 || rest.length === 2)) {
    const itemId = rest.length === 2 ? decodeURIComponent(rest[1]!) : undefined;
    if (!itemId && method !== "POST") return undefined;
    if (itemId && method !== "PUT" && method !== "DELETE") return undefined;
    if (kind === "rooms") {
      if (method === "DELETE") billing.deleteRoom(projectId, itemId!);
      else billing.saveRoom(projectId, await body(), itemId);
    } else if (kind === "common-areas") {
      if (method === "DELETE") billing.deleteCommonArea(projectId, itemId!);
      else billing.saveCommonArea(projectId, await body(), itemId);
    } else {
      if (method === "DELETE") billing.deleteTenant(projectId, itemId!);
      else billing.saveTenant(projectId, await body(), itemId);
    }
    return overview();
  }

  if (rest[0] === "months" && rest.length >= 2) {
    const month = billingMonth(decodeURIComponent(rest[1]!));
    const read = { metadataStore, user, workspaceId: context.workspaceId, projectId, month, today };
    const invoices = () => billingInvoiceViews(metadataStore, projectId, month.key, today);
    if (rest.length === 2 && method === "GET") {
      const { setup: _setup, ...view } = await calculateBillingMonth(read);
      return json({ ...view, invoices: invoices() });
    }
    if (rest.length === 3 && rest[2] === "prepare" && method === "POST") {
      const view = await prepareBillingMonth(read);
      return json({ ...view, invoices: invoices() });
    }
    if (rest.length === 3 && rest[2] === "issue" && method === "POST") {
      const input = await body();
      const invoiceIds = Array.isArray(input.invoiceIds) ? input.invoiceIds.filter((id): id is string => typeof id === "string") : undefined;
      const issued = issueBillingInvoices({ metadataStore, projectId, monthKey: month.key, userId: user.id, issueDate: today, ...(invoiceIds ? { invoiceIds } : {}) });
      const email = billing.getSettings(projectId)?.emailOnIssue && issued.length > 0
        ? await emailBillingInvoices({ metadataStore, projectId, invoices: issued, delivery: createMailDelivery(), trigger: "auto", userId: user.id, today })
        : undefined;
      return json({ invoices: invoices(), ...(email ? { email } : {}) });
    }
    if (rest.length === 3 && rest[2] === "email" && method === "POST") {
      const email = await emailBillingInvoices({
        metadataStore, projectId, invoices: billing.listInvoices(projectId, month.key), delivery: createMailDelivery(), trigger: "manual", userId: user.id, today,
      });
      return json({ invoices: invoices(), email });
    }
    if (rest.length === 3 && rest[2] === "pdf" && method === "GET") {
      const withDrafts = new URL(request.url ?? "/", "http://localhost").searchParams.get("drafts") === "1";
      const invoices = billing.listInvoices(projectId, month.key)
        .filter((invoice) => invoice.status === "issued" || (withDrafts && invoice.status === "draft"));
      const settings = billing.getSettings(projectId);
      const pdf = await renderBillingInvoicesPdf(invoices, settings?.logoDataUrl ? { logoDataUrl: settings.logoDataUrl } : {});
      return pdfResponse(pdf, billingPdfFileName({ monthKey: month.key }));
    }
    return undefined;
  }

  if (rest[0] === "invoices" && (rest.length === 3 || rest.length === 4)) {
    const invoice = billing.getInvoice(projectId, decodeURIComponent(rest[1]!));
    const invoices = () => json({ invoices: billingInvoiceViews(metadataStore, projectId, invoice.periodKey, today) });
    if (rest.length === 3 && rest[2] === "pdf" && method === "GET") {
      const settings = billing.getSettings(projectId);
      const pdf = await renderBillingInvoicesPdf([invoice], settings?.logoDataUrl ? { logoDataUrl: settings.logoDataUrl } : {});
      return pdfResponse(pdf, billingPdfFileName({ invoice }));
    }
    if (rest.length === 3 && rest[2] === "void" && method === "POST") {
      billing.voidInvoice(projectId, invoice.id, user.id);
      return invoices();
    }
    if (rest.length === 3 && rest[2] === "email" && method === "POST") {
      if (invoice.status !== "issued") throw new Error("ENERGYIQ_BILLING_INVOICE_NOT_ISSUED_CONFLICT");
      const email = await emailBillingInvoices({ metadataStore, projectId, invoices: [invoice], delivery: createMailDelivery(), trigger: "manual", userId: user.id, today });
      return json({ invoices: billingInvoiceViews(metadataStore, projectId, invoice.periodKey, today), email });
    }
    if (rest.length === 3 && rest[2] === "payments" && method === "POST") {
      const input = await body();
      // Money cannot have arrived after today at the site.
      if (typeof input.paidOn === "string" && input.paidOn > today) throw new Error("ENERGYIQ_BILLING_PAYMENT_DATE_INVALID");
      billing.recordPayment(projectId, invoice.id, input, user.id);
      return invoices();
    }
    if (rest.length === 4 && rest[2] === "payments" && method === "DELETE") {
      const paymentId = decodeURIComponent(rest[3]!);
      if (!billing.listPayments(projectId, { invoiceId: invoice.id }).some((payment) => payment.id === paymentId)) {
        throw new Error("ENERGYIQ_BILLING_PAYMENT_NOT_FOUND");
      }
      billing.deletePayment(projectId, paymentId);
      return invoices();
    }
  }
  return undefined;
};

/** Everything the Billing page shows before a month is chosen. */
export const billingOverview = (metadataStore: MetadataStore, projectId: string, today: string) => {
  const setup = loadBillingSetup(metadataStore, projectId);
  const billing = metadataStore.energyIq.billing;
  const all = withPaymentsAndEmails(billing.listInvoices(projectId), billing.listPayments(projectId), [], today);
  const byMonth = new Map<string, typeof all>();
  for (const invoice of all) {
    const month = byMonth.get(invoice.periodKey);
    if (month) month.push(invoice);
    else byMonth.set(invoice.periodKey, [invoice]);
  }
  const months = [...byMonth].map(([key, invoices]) => {
    const totals = monthPaymentTotals(invoices);
    return {
      key,
      drafts: invoices.filter((invoice) => invoice.status === "draft").length,
      issued: invoices.filter((invoice) => invoice.status === "issued").length,
      voided: invoices.filter((invoice) => invoice.status === "void").length,
      issuedAmount: totals.issued,
      paidAmount: totals.paid,
      outstandingAmount: totals.outstanding,
    };
  });
  return {
    projectId,
    today,
    settings: setup.settings ?? null,
    defaults: billingDefaults(metadataStore, projectId, today),
    sitePeakWindows: sitePeakWindows(metadataStore, projectId, today),
    siteHolidaysOffPeak: siteHolidaysOffPeak(metadataStore, projectId, today),
    rooms: setup.rooms,
    commonAreas: setup.commonAreas,
    tenants: setup.tenants,
    months: months.sort((left, right) => right.key.localeCompare(left.key)),
    outstanding: billingOutstanding(metadataStore, projectId, today),
    // How email leaves this server, as report schedules show it: "test" saves messages on the server only.
    emailMode: createMailDelivery().mode,
    canEdit: true,
  };
};

const pdfResponse = (pdf: Buffer, filename: string): ConfigApiResponse => ({
  status: 200,
  headers: { ...NO_STORE, "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${filename}"` },
  body: pdf,
});

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
