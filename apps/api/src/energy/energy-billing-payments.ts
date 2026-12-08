import type {
  EnergyIqBillingInvoice,
  EnergyIqBillingInvoiceEmail,
  EnergyIqBillingPayment,
  MetadataStore,
} from "@datafoundry/metadata";

import type { BillingInvoiceDetails } from "./energy-billing.js";

/**
 * What tenants have paid. Each issued invoice is Unpaid, Part paid or Paid from the payments recorded against it, and
 * Overdue once its due date has passed while something is still owed. Drafts and void invoices have no payment state.
 * Sums are worked in cents so that recorded payments add up exactly to the invoice amount.
 */

export type BillingPaymentStatus = "unpaid" | "part_paid" | "paid";

export type BillingInvoicePayment = {
  status: BillingPaymentStatus;
  paid: number;
  outstanding: number;
  /** The due date has passed and something is still owed. */
  overdue: boolean;
  payments: EnergyIqBillingPayment[];
};

/** The latest attempt to email the invoice, and how many times it has gone out. */
export type BillingInvoiceEmailState = Pick<EnergyIqBillingInvoiceEmail, "status" | "mode" | "to" | "sentAt" | "error"> & { sentCount: number };

export type BillingInvoiceView = EnergyIqBillingInvoice & { payment?: BillingInvoicePayment; email?: BillingInvoiceEmailState };

export type BillingOutstanding = {
  /** One line per currency (normally just the site's own). */
  totals: Array<{ currency: string; outstanding: number; overdue: number; invoices: number }>;
  /** Tenants who still owe something, most owed first. */
  tenants: Array<{
    tenantId: string;
    name: string;
    roomName: string;
    currency: string;
    outstanding: number;
    overdue: number;
    invoices: number;
    oldestDueDate?: string;
  }>;
};

const cents = (value: number): number => Math.round(value * 100);
const money = (valueInCents: number): number => valueInCents / 100;

export const invoicePayment = (invoice: EnergyIqBillingInvoice, payments: readonly EnergyIqBillingPayment[], today: string): BillingInvoicePayment => {
  const paidCents = payments.reduce((sum, payment) => sum + cents(payment.amount), 0);
  const outstandingCents = Math.max(0, cents(invoice.amount) - paidCents);
  const status: BillingPaymentStatus = outstandingCents === 0 ? "paid" : paidCents > 0 ? "part_paid" : "unpaid";
  return {
    status,
    paid: money(paidCents),
    outstanding: money(outstandingCents),
    overdue: status !== "paid" && Boolean(invoice.dueDate && invoice.dueDate < today),
    payments: [...payments],
  };
};

/** A month's invoices with what has been paid on each and whether each was emailed. */
export const billingInvoiceViews = (metadataStore: MetadataStore, projectId: string, periodKey: string, today: string): BillingInvoiceView[] => {
  const billing = metadataStore.energyIq.billing;
  const invoices = billing.listInvoices(projectId, periodKey);
  return withPaymentsAndEmails(invoices, billing.listPayments(projectId, { periodKey }), billing.listInvoiceEmails(projectId, { periodKey }), today);
};

export const withPaymentsAndEmails = (
  invoices: readonly EnergyIqBillingInvoice[],
  payments: readonly EnergyIqBillingPayment[],
  emails: readonly EnergyIqBillingInvoiceEmail[],
  today: string,
): BillingInvoiceView[] => {
  const paymentsByInvoice = groupBy(payments, (payment) => payment.invoiceId);
  const emailsByInvoice = groupBy(emails, (email) => email.invoiceId);
  return invoices.map((invoice) => {
    const sent = emailsByInvoice.get(invoice.id) ?? [];
    const last = sent.at(-1);
    return {
      ...invoice,
      ...(invoice.status === "issued" ? { payment: invoicePayment(invoice, paymentsByInvoice.get(invoice.id) ?? [], today) } : {}),
      ...(last ? {
        email: {
          status: last.status,
          mode: last.mode,
          to: last.to,
          sentAt: last.sentAt,
          ...(last.error ? { error: last.error } : {}),
          sentCount: sent.filter((email) => email.status === "sent").length,
        },
      } : {}),
    };
  });
};

/** Everything still owed on the site's issued invoices, in total and by tenant. */
export const billingOutstanding = (metadataStore: MetadataStore, projectId: string, today: string): BillingOutstanding => {
  const billing = metadataStore.energyIq.billing;
  const paymentsByInvoice = groupBy(billing.listPayments(projectId), (payment) => payment.invoiceId);
  const totals = new Map<string, { currency: string; outstanding: number; overdue: number; invoices: number }>();
  const tenants = new Map<string, BillingOutstanding["tenants"][number] & { outstandingCents: number; overdueCents: number }>();
  for (const invoice of billing.listInvoices(projectId)) {
    if (invoice.status !== "issued") continue;
    const payment = invoicePayment(invoice, paymentsByInvoice.get(invoice.id) ?? [], today);
    if (payment.outstanding <= 0) continue;
    const owed = cents(payment.outstanding);
    const late = payment.overdue ? owed : 0;
    const total = totals.get(invoice.currency) ?? { currency: invoice.currency, outstanding: 0, overdue: 0, invoices: 0 };
    total.outstanding += owed;
    total.overdue += late;
    total.invoices += 1;
    totals.set(invoice.currency, total);
    const details = invoice.details as Partial<BillingInvoiceDetails>;
    const key = `${invoice.tenantId}\u0000${invoice.currency}`;
    const tenant = tenants.get(key) ?? {
      tenantId: invoice.tenantId,
      name: details.tenant?.name ?? "",
      roomName: details.tenant?.roomName ?? "",
      currency: invoice.currency,
      outstanding: 0,
      overdue: 0,
      invoices: 0,
      outstandingCents: 0,
      overdueCents: 0,
    };
    tenant.outstandingCents += owed;
    tenant.overdueCents += late;
    tenant.invoices += 1;
    if (invoice.dueDate && (!tenant.oldestDueDate || invoice.dueDate < tenant.oldestDueDate)) tenant.oldestDueDate = invoice.dueDate;
    tenants.set(key, tenant);
  }
  return {
    totals: [...totals.values()]
      .map((total) => ({ ...total, outstanding: money(total.outstanding), overdue: money(total.overdue) }))
      .sort((left, right) => left.currency.localeCompare(right.currency)),
    tenants: [...tenants.values()]
      .map(({ outstandingCents, overdueCents, ...tenant }) => ({ ...tenant, outstanding: money(outstandingCents), overdue: money(overdueCents) }))
      .sort((left, right) => right.outstanding - left.outstanding || left.name.localeCompare(right.name)),
  };
};

/** Amount issued, paid and still owed for a month's issued invoices (in each currency used). */
export const monthPaymentTotals = (invoices: readonly BillingInvoiceView[]): { issued: number; paid: number; outstanding: number; overdue: number } => {
  let issued = 0;
  let paid = 0;
  let outstanding = 0;
  let overdue = 0;
  for (const invoice of invoices) {
    if (invoice.status !== "issued" || !invoice.payment) continue;
    issued += cents(invoice.amount);
    paid += cents(invoice.payment.paid);
    outstanding += cents(invoice.payment.outstanding);
    if (invoice.payment.overdue) overdue += cents(invoice.payment.outstanding);
  }
  return { issued: money(issued), paid: money(paid), outstanding: money(outstanding), overdue: money(overdue) };
};

const groupBy = <T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
};
