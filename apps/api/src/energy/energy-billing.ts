import { readEnergyMeterDailyUse, type EnergyPeakWindow } from "@datafoundry/data-gateway";
import type {
  EnergyIqBillingCommonArea,
  EnergyIqBillingInvoice,
  EnergyIqBillingRoom,
  EnergyIqBillingSettings,
  EnergyIqBillingTenant,
  MetadataStore,
  UserRecord,
} from "@datafoundry/metadata";

import {
  billingDates,
  calculateBilling,
  type BillingRate,
  type BillingResult,
  type MeterDayUse,
  type TenantBill,
} from "./billing-calculation.js";
import { activeTariffEntry, localDate } from "./energy-portfolio.js";
import { withEnergyProjectPublicationReadLock } from "./energy-project-materialization.js";
import { resolvePublishedEnergyQueryContext } from "./project-analysis-resolver.js";

/**
 * Tenant billing for a site, month by month: the rooms, common areas and tenants kept in the metadata store, the
 * site's peak hours from its published rate, and each meter's use per day from the published readings, put through
 * calculateBilling(). Preparing a month saves one draft invoice per tenant with its own copy of the figures and names;
 * issuing numbers them; an issued invoice never changes.
 */

export type BillingMonth = { key: string; from: string; to: string };

export type BillingSetup = {
  settings: EnergyIqBillingSettings | undefined;
  rooms: EnergyIqBillingRoom[];
  commonAreas: EnergyIqBillingCommonArea[];
  tenants: EnergyIqBillingTenant[];
};

/** A reading problem on one meter in the month, with the rooms and common areas it measures. */
export type BillingReadingIssue = {
  meterId: string;
  places: string[];
  missingDays: string[];
  estimatedDays: string[];
};

export type BillingMonthView = {
  month: BillingMonth;
  currency: string;
  /** The site's peak hours used for peak prices (empty without a time-of-day price or rate). */
  peakWindows: EnergyPeakWindow[];
  /** The site's rate makes public holidays off-peak all day (only when peak prices apply). */
  holidaysOffPeak: boolean;
  /** The month's public holidays from the site's operating calendar, charged off-peak all day. */
  offPeakHolidays: string[];
  calculation: Omit<BillingResult, "readingIssues"> & { readingIssues: BillingReadingIssue[] };
  /** Days of the month whose readings may still come in (today and later). */
  openDays: number;
  invoices: EnergyIqBillingInvoice[];
};

/** What an invoice keeps of the moment it was prepared, so later changes to names or prices do not alter it. */
export type BillingInvoiceDetails = {
  siteName: string;
  issuer: { name: string; details: string };
  tenant: { name: string; email?: string; phone?: string; roomName: string; beds: number };
  bill: TenantBill;
  peakWindows: EnergyPeakWindow[];
  /** Public holidays were off-peak all day; offPeakHolidays are the ones in this bill's days. */
  holidaysOffPeak?: boolean;
  offPeakHolidays?: string[];
  readingIssues: BillingReadingIssue[];
  paymentNote?: string;
};

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/u;

export const billingMonth = (key: string): BillingMonth => {
  const match = MONTH.exec(key);
  if (!match) throw new Error("ENERGYIQ_BILLING_PERIOD_INVALID");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { key, from: `${key}-01`, to: `${key}-${String(last).padStart(2, "0")}` };
};

/** The month before the one that contains this local date. */
export const previousBillingMonth = (today: string): BillingMonth => {
  const [year, month] = today.split("-").map(Number);
  const previous = new Date(Date.UTC(year!, month! - 2, 1));
  return billingMonth(previous.toISOString().slice(0, 7));
};

export const loadBillingSetup = (metadataStore: MetadataStore, projectId: string): BillingSetup => {
  const billing = metadataStore.energyIq.billing;
  return {
    settings: billing.getSettings(projectId),
    rooms: billing.listRooms(projectId),
    commonAreas: billing.listCommonAreas(projectId),
    tenants: billing.listTenants(projectId),
  };
};

/** The site's peak hours, when its published rate has them. */
export const sitePeakWindows = (metadataStore: MetadataStore, projectId: string, date: string): EnergyPeakWindow[] =>
  (activeTariffEntry(metadataStore, projectId, date)?.time_of_use?.peak_windows ?? []).map((window) => ({
    days: [...window.days],
    from: window.from,
    to: window.to,
  }));

/** Whether the site's published rate makes public holidays off-peak all day. */
export const siteHolidaysOffPeak = (metadataStore: MetadataStore, projectId: string, date: string): boolean =>
  activeTariffEntry(metadataStore, projectId, date)?.time_of_use?.holidays_off_peak === true;

/**
 * The public holidays between two local dates in the site's published operating calendar (its site-wide entries).
 * Dates the calendar does not cover are simply not holidays.
 */
export const sitePublicHolidays = (metadataStore: MetadataStore, projectId: string, from: string, to: string): string[] => {
  const policy = metadataStore.energyIq.operationalPolicy;
  const version = policy.getActivePolicyVersions(projectId).business_calendar_version;
  if (!version) return [];
  let entries;
  try {
    entries = policy.getOperatingCalendar(version).entries.filter((entry) => entry.owner.kind === "project");
  } catch {
    return [];
  }
  return billingDates(from, to).filter((date) => {
    const entry = entries
      .filter((candidate) => candidate.effective_from.slice(0, 10) <= date && (!candidate.effective_to || date < candidate.effective_to.slice(0, 10)))
      .sort((left, right) => left.effective_from.localeCompare(right.effective_from))
      .at(-1);
    return entry?.exceptions?.some((exception) => exception.date === date && exception.classification === "public_holiday") ?? false;
  });
};

/** The same use with nothing counted as peak on the given dates. */
export const withOffPeakDates = (
  use: Map<string, Map<string, MeterDayUse>>,
  dates: ReadonlySet<string>,
): Map<string, Map<string, MeterDayUse>> => {
  if (dates.size === 0) return use;
  return new Map([...use].map(([meterId, days]) => [
    meterId,
    new Map([...days].map(([date, day]) => [date, dates.has(date) ? { ...day, peakKwh: 0 } : day])),
  ]));
};

/** Defaults for a site that has not set billing up yet: its rate's currency and price. */
export const billingDefaults = (metadataStore: MetadataStore, projectId: string, today: string): { currency: string; pricePerKwh: number | null } => {
  const tariff = activeTariffEntry(metadataStore, projectId, today);
  const project = metadataStore.energyIq.getProject(projectId);
  const currency = tariff?.currency ?? (/^my/iu.test(String(project.region ?? "")) ? "MYR" : "SGD");
  return { currency, pricePerKwh: tariff?.rate_per_kwh ?? null };
};

const rateFor = (prices: { pricePerKwh: number; peakPricePerKwh?: number | undefined }, peak: boolean): BillingRate =>
  peak && prices.peakPricePerKwh !== undefined
    ? { kind: "time_of_day", peakPricePerKwh: prices.peakPricePerKwh, offPeakPricePerKwh: prices.pricePerKwh }
    : { kind: "flat", pricePerKwh: prices.pricePerKwh };

/** Each meter's use per day in the month, from the site's published readings. */
export const readBillingMeterUse = async (input: {
  metadataStore: MetadataStore;
  user: UserRecord;
  workspaceId: string;
  projectId: string;
  month: BillingMonth;
  today: string;
  meterIds: string[];
  peakWindows: EnergyPeakWindow[];
}): Promise<Map<string, Map<string, MeterDayUse>>> => {
  const use = new Map<string, Map<string, MeterDayUse>>();
  if (input.meterIds.length === 0 || input.month.from > input.today) return use;
  const to = input.month.to < input.today ? input.month.to : input.today;
  const rows = await withEnergyProjectPublicationReadLock(input, async () => {
    const { context } = resolvePublishedEnergyQueryContext({
      metadataStore: input.metadataStore,
      user: input.user,
      workspaceId: input.workspaceId,
      request: { projectId: input.projectId, period: "Custom", from: input.month.from, to },
    });
    return await readEnergyMeterDailyUse({
      metadataStore: input.metadataStore,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      dataSnapshotId: context.dataSnapshotId,
      resource: context.resource,
      meterPointIds: input.meterIds,
      fromDate: input.month.from,
      toDate: to,
      timezone: context.timezone,
      peakWindows: input.peakWindows,
    });
  });
  for (const row of rows) {
    const days = use.get(row.meterPointId) ?? new Map<string, MeterDayUse>();
    days.set(row.localDate, { kwh: row.usageKwh, peakKwh: row.peakKwh, estimated: row.estimated });
    use.set(row.meterPointId, days);
  }
  return use;
};

/** Works out the month's bills without saving anything. */
export const calculateBillingMonth = async (input: {
  metadataStore: MetadataStore;
  user: UserRecord;
  workspaceId: string;
  projectId: string;
  month: BillingMonth;
  today: string;
  readUse?: typeof readBillingMeterUse;
}): Promise<Omit<BillingMonthView, "invoices"> & { setup: BillingSetup }> => {
  const setup = loadBillingSetup(input.metadataStore, input.projectId);
  const settings = setup.settings;
  if (!settings) throw new Error("ENERGYIQ_BILLING_SETTINGS_REQUIRED");
  const wantsPeak = settings.peakPricePerKwh !== undefined || setup.tenants.some((tenant) => tenant.peakPricePerKwh !== undefined);
  const peakWindows = wantsPeak ? sitePeakWindows(input.metadataStore, input.projectId, input.month.to) : [];
  const peak = peakWindows.length > 0;
  // With a rate that makes public holidays off-peak, use on the site's public holidays is charged off-peak all day.
  const holidaysOffPeak = peak && siteHolidaysOffPeak(input.metadataStore, input.projectId, input.month.to);
  const offPeakHolidays = holidaysOffPeak ? sitePublicHolidays(input.metadataStore, input.projectId, input.month.from, input.month.to) : [];
  const meterIds = [...new Set([...setup.rooms, ...setup.commonAreas].flatMap((place) => place.meterIds))];
  const use = withOffPeakDates(await (input.readUse ?? readBillingMeterUse)({ ...input, meterIds, peakWindows }), new Set(offPeakHolidays));
  const result = calculateBilling({
    periodFrom: input.month.from,
    periodTo: input.month.to,
    rate: rateFor(settings, peak),
    rooms: setup.rooms.map((room) => ({ id: room.id, name: room.name, beds: room.beds, meterIds: room.meterIds })),
    commonAreas: setup.commonAreas.map((area) => ({ id: area.id, name: area.name, meterIds: area.meterIds, roomIds: area.roomIds, split: area.split })),
    tenants: setup.tenants.map((tenant) => ({
      id: tenant.id,
      name: tenant.name,
      roomId: tenant.roomId,
      beds: tenant.beds,
      moveIn: tenant.moveIn,
      moveOut: tenant.moveOut ?? null,
      allowanceKwhPerMonth: tenant.allowanceKwhPerMonth ?? null,
      rate: tenant.pricePerKwh === undefined && tenant.peakPricePerKwh === undefined
        ? null
        : rateFor({ pricePerKwh: tenant.pricePerKwh ?? settings.pricePerKwh, peakPricePerKwh: tenant.peakPricePerKwh ?? settings.peakPricePerKwh }, peak),
    })),
    use,
  });
  // Days still to come (or today, whose readings are not all in) are not missing readings yet.
  const openFrom = input.today > input.month.from ? input.today : input.month.from;
  const openDays = input.today > input.month.to ? 0 : daysBetween(openFrom, input.month.to) + 1;
  const places = new Map<string, string[]>();
  for (const place of [...setup.rooms, ...setup.commonAreas]) {
    for (const meterId of place.meterIds) places.set(meterId, [...(places.get(meterId) ?? []), place.name]);
  }
  const readingIssues = result.readingIssues
    .map((issue) => ({
      meterId: issue.meterId,
      places: places.get(issue.meterId) ?? [],
      missingDays: issue.missingDays.filter((day) => day < input.today),
      estimatedDays: issue.estimatedDays,
    }))
    .filter((issue) => issue.missingDays.length > 0 || issue.estimatedDays.length > 0);
  return {
    setup,
    month: input.month,
    currency: settings.currency,
    peakWindows,
    holidaysOffPeak,
    offPeakHolidays,
    calculation: { ...result, readingIssues },
    openDays,
  };
};

/** Saves the month's bills as draft invoices, replacing earlier drafts (issued invoices are kept). */
export const prepareBillingMonth = async (input: Parameters<typeof calculateBillingMonth>[0]): Promise<BillingMonthView> => {
  const view = await calculateBillingMonth(input);
  const settings = view.setup.settings!;
  const project = input.metadataStore.energyIq.getProject(input.projectId);
  const roomNames = new Map(view.setup.rooms.map((room) => [room.id, room.name]));
  const tenants = new Map(view.setup.tenants.map((tenant) => [tenant.id, tenant]));
  const drafts = view.calculation.bills.map((bill) => {
    const tenant = tenants.get(bill.tenantId)!;
    const room = view.setup.rooms.find((candidate) => candidate.id === bill.roomId);
    const areaMeters = new Set(view.setup.commonAreas
      .filter((area) => bill.commonAreas.some((share) => share.commonAreaId === area.id))
      .flatMap((area) => area.meterIds));
    const meters = new Set([...(room?.meterIds ?? []), ...areaMeters]);
    const details: BillingInvoiceDetails = {
      siteName: project.name,
      issuer: { name: settings.issuerName, details: settings.issuerDetails },
      tenant: {
        name: tenant.name,
        ...(tenant.email ? { email: tenant.email } : {}),
        ...(tenant.phone ? { phone: tenant.phone } : {}),
        roomName: roomNames.get(bill.roomId) ?? "",
        beds: tenant.beds,
      },
      bill,
      peakWindows: view.peakWindows,
      ...(view.holidaysOffPeak
        ? { holidaysOffPeak: true, offPeakHolidays: view.offPeakHolidays.filter((day) => day >= bill.from && day <= bill.to) }
        : {}),
      readingIssues: view.calculation.readingIssues
        .filter((issue) => meters.has(issue.meterId))
        .map((issue) => ({
          ...issue,
          missingDays: issue.missingDays.filter((day) => day >= bill.from && day <= bill.to),
          estimatedDays: issue.estimatedDays.filter((day) => day >= bill.from && day <= bill.to),
        }))
        .filter((issue) => issue.missingDays.length > 0 || issue.estimatedDays.length > 0),
      ...(settings.paymentNote ? { paymentNote: settings.paymentNote } : {}),
    };
    return {
      tenantId: bill.tenantId,
      periodFrom: bill.from,
      periodTo: bill.to,
      currency: settings.currency,
      amount: bill.amount,
      details: details as unknown as Record<string, unknown>,
    };
  });
  // Saved in the order they are listed and numbered: by room, then tenant.
  drafts.sort((left, right) => draftSortKey(left.details).localeCompare(draftSortKey(right.details)));
  const invoices = input.metadataStore.energyIq.billing.replaceDrafts(input.projectId, input.month.key, drafts);
  const { setup: _setup, ...rest } = view;
  return { ...rest, invoices };
};

/** Issues the month's drafts (all, or the ones given), numbering them in order of room and tenant. */
export const issueBillingInvoices = (input: {
  metadataStore: MetadataStore;
  projectId: string;
  monthKey: string;
  userId: string;
  issueDate: string;
  invoiceIds?: readonly string[];
}): EnergyIqBillingInvoice[] => {
  const billing = input.metadataStore.energyIq.billing;
  const wanted = input.invoiceIds ? new Set(input.invoiceIds) : undefined;
  const drafts = billing.listInvoices(input.projectId, input.monthKey)
    .filter((invoice) => invoice.status === "draft" && (!wanted || wanted.has(invoice.id)))
    .sort((left, right) => invoiceSortKey(left).localeCompare(invoiceSortKey(right)));
  return drafts.map((invoice) => billing.issueInvoice(input.projectId, invoice.id, input.userId, input.issueDate));
};

/**
 * A draft may be issued once the last day it covers is over at the site. Before that its readings are not all in: the
 * invoice would bill part of the period, and the rest would never be billed because the tenant then has an invoice.
 */
export const draftPeriodOver = (invoice: Pick<EnergyIqBillingInvoice, "periodTo">, today: string): boolean => invoice.periodTo < today;

/**
 * Whether a saved draft no longer matches the month as it works out now (readings arrived, a price, a tenant's dates
 * or a room changed, or the tenant was removed). Issuing it would send figures nobody has just looked at.
 */
export const draftOutOfDate = (
  invoice: Pick<EnergyIqBillingInvoice, "tenantId" | "amount" | "periodFrom" | "periodTo">,
  bills: ReadonlyArray<Pick<TenantBill, "tenantId" | "amount" | "from" | "to">>,
): boolean => {
  const bill = bills.find((candidate) => candidate.tenantId === invoice.tenantId);
  return !bill || bill.from !== invoice.periodFrom || bill.to !== invoice.periodTo || Math.round(bill.amount * 100) !== Math.round(invoice.amount * 100);
};

/**
 * Issues the month's drafts as the Billing page does: only drafts whose period is over, and only while they still
 * match the month as it works out now. Asked for by id, a draft that cannot be issued yet is an error; asked for the
 * whole month, drafts still running are left as drafts.
 */
export const issueCheckedBillingInvoices = async (
  input: Parameters<typeof calculateBillingMonth>[0] & { invoiceIds?: readonly string[] },
): Promise<EnergyIqBillingInvoice[]> => {
  const wanted = input.invoiceIds ? new Set(input.invoiceIds) : undefined;
  const drafts = input.metadataStore.energyIq.billing.listInvoices(input.projectId, input.month.key)
    .filter((invoice) => invoice.status === "draft" && (!wanted || wanted.has(invoice.id)));
  const ready = drafts.filter((invoice) => draftPeriodOver(invoice, input.today));
  if (ready.length < drafts.length && (wanted || ready.length === 0)) throw new Error("ENERGYIQ_BILLING_PERIOD_OPEN_CONFLICT");
  if (ready.length === 0) return [];
  const { calculation } = await calculateBillingMonth(input);
  if (ready.some((invoice) => draftOutOfDate(invoice, calculation.bills))) throw new Error("ENERGYIQ_BILLING_DRAFTS_CHANGED_CONFLICT");
  return issueBillingInvoices({
    metadataStore: input.metadataStore, projectId: input.projectId, monthKey: input.month.key, userId: input.user.id,
    issueDate: input.today, invoiceIds: ready.map((invoice) => invoice.id),
  });
};

/** Whether a draft's figures rest on readings with gaps (days with none, or estimated). */
export const invoiceHasReadingIssues = (invoice: EnergyIqBillingInvoice): boolean =>
  ((invoice.details as Partial<BillingInvoiceDetails>).readingIssues ?? []).length > 0;

export const siteToday = (timezone: string, now = new Date()): string => localDate(now, timezone);

const draftSortKey = (details: Record<string, unknown>): string => {
  const tenant = (details as Partial<BillingInvoiceDetails>).tenant;
  return `${tenant?.roomName ?? ""}\u0000${tenant?.name ?? ""}`;
};
const invoiceSortKey = (invoice: EnergyIqBillingInvoice): string => `${draftSortKey(invoice.details)}\u0000${invoice.id}`;

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
