import type { IncomingMessage } from "node:http";
import { createSuccessResult } from "@datafoundry/contracts";
import type { MetadataStore, UserRecord } from "@datafoundry/metadata";

import type { ConfigApiContext, ConfigApiResponse } from "../routes/types.js";
import {
  billingDefaults,
  billingMonth,
  calculateBillingMonth,
  issueBillingInvoices,
  loadBillingSetup,
  prepareBillingMonth,
  siteToday,
  sitePeakWindows,
} from "./energy-billing.js";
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
 *   POST   projects/:id/billing/months/:month/issue     issue its drafts ({ invoiceIds? })
 *   GET    projects/:id/billing/months/:month/pdf       its issued invoices in one PDF (drafts with ?drafts=1)
 *   GET    projects/:id/billing/invoices/:invoiceId/pdf one invoice as a PDF
 *   POST   projects/:id/billing/invoices/:invoiceId/void   void an issued invoice, or throw a draft away
 * Returns undefined for any other path.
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
    if (rest.length === 2 && method === "GET") {
      const { setup: _setup, ...view } = await calculateBillingMonth(read);
      return json({ ...view, invoices: billing.listInvoices(projectId, month.key) });
    }
    if (rest.length === 3 && rest[2] === "prepare" && method === "POST") return json(await prepareBillingMonth(read));
    if (rest.length === 3 && rest[2] === "issue" && method === "POST") {
      const input = await body();
      const invoiceIds = Array.isArray(input.invoiceIds) ? input.invoiceIds.filter((id): id is string => typeof id === "string") : undefined;
      issueBillingInvoices({ metadataStore, projectId, monthKey: month.key, userId: user.id, issueDate: today, ...(invoiceIds ? { invoiceIds } : {}) });
      return json({ invoices: billing.listInvoices(projectId, month.key) });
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

  if (rest[0] === "invoices" && rest.length === 3) {
    const invoice = billing.getInvoice(projectId, decodeURIComponent(rest[1]!));
    if (rest[2] === "pdf" && method === "GET") {
      const settings = billing.getSettings(projectId);
      const pdf = await renderBillingInvoicesPdf([invoice], settings?.logoDataUrl ? { logoDataUrl: settings.logoDataUrl } : {});
      return pdfResponse(pdf, billingPdfFileName({ invoice }));
    }
    if (rest[2] === "void" && method === "POST") {
      billing.voidInvoice(projectId, invoice.id, user.id);
      return json({ invoices: billing.listInvoices(projectId, invoice.periodKey) });
    }
  }
  return undefined;
};

/** Everything the Billing page shows before a month is chosen. */
export const billingOverview = (metadataStore: MetadataStore, projectId: string, today: string) => {
  const setup = loadBillingSetup(metadataStore, projectId);
  const months = new Map<string, { key: string; drafts: number; issued: number; voided: number; issuedAmount: number }>();
  for (const invoice of metadataStore.energyIq.billing.listInvoices(projectId)) {
    const entry = months.get(invoice.periodKey) ?? { key: invoice.periodKey, drafts: 0, issued: 0, voided: 0, issuedAmount: 0 };
    if (invoice.status === "draft") entry.drafts += 1;
    else if (invoice.status === "issued") {
      entry.issued += 1;
      entry.issuedAmount = Math.round((entry.issuedAmount + invoice.amount) * 100) / 100;
    } else entry.voided += 1;
    months.set(invoice.periodKey, entry);
  }
  return {
    projectId,
    today,
    settings: setup.settings ?? null,
    defaults: billingDefaults(metadataStore, projectId, today),
    sitePeakWindows: sitePeakWindows(metadataStore, projectId, today),
    rooms: setup.rooms,
    commonAreas: setup.commonAreas,
    tenants: setup.tenants,
    months: [...months.values()].sort((left, right) => right.key.localeCompare(left.key)),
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
