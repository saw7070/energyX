import type {
  EnergyBillingCommonAreaDto,
  EnergyBillingCommonAreaInputDto,
  EnergyBillingInvoiceDto,
  EnergyBillingOverviewDto,
  EnergyBillingPaymentInputDto,
  EnergyBillingRoomDto,
  EnergyBillingRoomInputDto,
  EnergyBillingSettingsInputDto,
  EnergyBillingTenantBillDto,
  EnergyBillingTenantDto,
  EnergyBillingTenantInputDto,
} from "../../../lib/config-api";
import type { Picker } from "./site-changes-model";

/** Forms for Facility → Billing: drafts as typed, what is wrong with them, and what is sent. */

export const MAX_LOGO_BYTES = 400 * 1024;

export type SettingsDraft = {
  issuerName: string;
  issuerDetails: string;
  logoDataUrl: string | null;
  currency: string;
  price: string;
  peakPrice: string;
  invoicePrefix: string;
  paymentTermsDays: string;
  paymentNote: string;
  monthlyDrafts: boolean;
  autoIssue: boolean;
  emailOnIssue: boolean;
};
export type SettingsProblem = "issuer" | "price" | "peakPrice" | "currency";

export const settingsDraft = (overview: EnergyBillingOverviewDto): SettingsDraft => {
  const settings = overview.settings;
  return {
    issuerName: settings?.issuerName ?? "",
    issuerDetails: settings?.issuerDetails ?? "",
    logoDataUrl: settings?.logoDataUrl ?? null,
    currency: settings?.currency ?? overview.defaults.currency,
    price: settings ? String(settings.pricePerKwh) : overview.defaults.pricePerKwh === null ? "" : String(overview.defaults.pricePerKwh),
    peakPrice: settings?.peakPricePerKwh === undefined ? "" : String(settings.peakPricePerKwh),
    invoicePrefix: settings?.invoicePrefix ?? "INV-",
    paymentTermsDays: String(settings?.paymentTermsDays ?? 14),
    paymentNote: settings?.paymentNote ?? "",
    monthlyDrafts: settings?.monthlyDrafts ?? false,
    autoIssue: settings?.autoIssue ?? false,
    emailOnIssue: settings?.emailOnIssue ?? false,
  };
};

const priceOf = (value: string): number | null | "bad" => {
  if (!value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100 ? number : "bad";
};

export const settingsProblems = (draft: SettingsDraft): SettingsProblem[] => {
  const problems: SettingsProblem[] = [];
  if (!draft.issuerName.trim()) problems.push("issuer");
  const price = priceOf(draft.price);
  if (price === null || price === "bad") problems.push("price");
  if (priceOf(draft.peakPrice) === "bad") problems.push("peakPrice");
  if (!/^[A-Za-z]{3}$/u.test(draft.currency.trim())) problems.push("currency");
  return problems;
};

export const settingsInput = (draft: SettingsDraft): EnergyBillingSettingsInputDto => {
  const peak = priceOf(draft.peakPrice);
  const terms = Number(draft.paymentTermsDays);
  return {
    issuerName: draft.issuerName.trim(),
    issuerDetails: draft.issuerDetails.trim(),
    logoDataUrl: draft.logoDataUrl,
    currency: draft.currency.trim().toUpperCase(),
    pricePerKwh: priceOf(draft.price) as number,
    peakPricePerKwh: peak === "bad" ? null : peak,
    invoicePrefix: draft.invoicePrefix.trim(),
    paymentTermsDays: Number.isInteger(terms) && terms >= 0 && terms <= 120 ? terms : 14,
    paymentNote: draft.paymentNote.trim(),
    monthlyDrafts: draft.monthlyDrafts,
    autoIssue: draft.monthlyDrafts && draft.autoIssue,
    emailOnIssue: draft.emailOnIssue,
  };
};

export type RoomDraft = { name: string; beds: string; meterIds: string[] };
export type RoomProblem = "name" | "beds" | "meters";
export const roomDraft = (room: EnergyBillingRoomDto | null): RoomDraft =>
  ({ name: room?.name ?? "", beds: String(room?.beds ?? 1), meterIds: room?.meterIds ?? [] });
export const roomProblems = (draft: RoomDraft): RoomProblem[] => {
  const beds = Number(draft.beds);
  return [
    ...(!draft.name.trim() ? ["name" as const] : []),
    ...(!Number.isInteger(beds) || beds < 1 || beds > 50 ? ["beds" as const] : []),
    ...(draft.meterIds.length === 0 ? ["meters" as const] : []),
  ];
};
export const roomInput = (draft: RoomDraft): EnergyBillingRoomInputDto => ({ name: draft.name.trim(), beds: Number(draft.beds), meterIds: draft.meterIds });

export type AreaDraft = { name: string; meterIds: string[]; roomIds: string[]; split: "per_bed" | "per_room" };
export type AreaProblem = "name" | "meters" | "rooms";
export const areaDraft = (area: EnergyBillingCommonAreaDto | null): AreaDraft =>
  ({ name: area?.name ?? "", meterIds: area?.meterIds ?? [], roomIds: area?.roomIds ?? [], split: area?.split ?? "per_bed" });
export const areaProblems = (draft: AreaDraft): AreaProblem[] => [
  ...(!draft.name.trim() ? ["name" as const] : []),
  ...(draft.meterIds.length === 0 ? ["meters" as const] : []),
  ...(draft.roomIds.length === 0 ? ["rooms" as const] : []),
];
export const areaInput = (draft: AreaDraft): EnergyBillingCommonAreaInputDto =>
  ({ name: draft.name.trim(), meterIds: draft.meterIds, roomIds: draft.roomIds, split: draft.split });

export type TenantDraft = {
  name: string; email: string; phone: string; roomId: string; beds: string; moveIn: string; moveOut: string;
  allowance: string; price: string; peakPrice: string; note: string;
};
export type TenantProblem = "name" | "room" | "beds" | "moveIn" | "moveOut" | "email" | "allowance" | "price";
export const tenantDraft = (tenant: EnergyBillingTenantDto | null, rooms: EnergyBillingRoomDto[], today: string): TenantDraft => ({
  name: tenant?.name ?? "",
  email: tenant?.email ?? "",
  phone: tenant?.phone ?? "",
  roomId: tenant?.roomId ?? rooms[0]?.id ?? "",
  beds: String(tenant?.beds ?? 1),
  moveIn: tenant?.moveIn ?? today,
  moveOut: tenant?.moveOut ?? "",
  allowance: tenant?.allowanceKwhPerMonth === undefined ? "" : String(tenant.allowanceKwhPerMonth),
  price: tenant?.pricePerKwh === undefined ? "" : String(tenant.pricePerKwh),
  peakPrice: tenant?.peakPricePerKwh === undefined ? "" : String(tenant.peakPricePerKwh),
  note: tenant?.note ?? "",
});
export const tenantProblems = (draft: TenantDraft, rooms: EnergyBillingRoomDto[]): TenantProblem[] => {
  const room = rooms.find((candidate) => candidate.id === draft.roomId);
  const beds = Number(draft.beds);
  const allowance = draft.allowance.trim() ? Number(draft.allowance) : 0;
  return [
    ...(!draft.name.trim() ? ["name" as const] : []),
    ...(!room ? ["room" as const] : []),
    ...(room && (!Number.isInteger(beds) || beds < 1 || beds > room.beds) ? ["beds" as const] : []),
    ...(!/^\d{4}-\d{2}-\d{2}$/u.test(draft.moveIn) ? ["moveIn" as const] : []),
    ...(draft.moveOut && draft.moveOut < draft.moveIn ? ["moveOut" as const] : []),
    ...(draft.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(draft.email.trim()) ? ["email" as const] : []),
    ...(!Number.isFinite(allowance) || allowance < 0 ? ["allowance" as const] : []),
    ...(priceOf(draft.price) === "bad" || priceOf(draft.peakPrice) === "bad" ? ["price" as const] : []),
  ];
};
export const tenantInput = (draft: TenantDraft): EnergyBillingTenantInputDto => {
  const price = priceOf(draft.price);
  const peak = priceOf(draft.peakPrice);
  return {
    name: draft.name.trim(),
    email: draft.email.trim(),
    phone: draft.phone.trim(),
    roomId: draft.roomId,
    beds: Number(draft.beds),
    moveIn: draft.moveIn,
    moveOut: draft.moveOut,
    allowanceKwhPerMonth: draft.allowance.trim() ? Number(draft.allowance) : null,
    pricePerKwh: price === "bad" ? null : price,
    peakPricePerKwh: peak === "bad" ? null : peak,
    note: draft.note.trim(),
  };
};

export type PaymentDraft = { amount: string; paidOn: string; method: string; note: string };
export type PaymentProblem = "amount" | "tooMuch" | "date";
const cents = (value: number): number => Math.round(value * 100);
/** A new payment starts as the amount still owed, received today. */
export const paymentDraft = (outstanding: number, today: string): PaymentDraft => ({ amount: outstanding > 0 ? outstanding.toFixed(2) : "", paidOn: today, method: "", note: "" });
export const paymentProblems = (draft: PaymentDraft, outstanding: number, today: string): PaymentProblem[] => {
  const amount = Number(draft.amount.trim());
  const amountOk = draft.amount.trim() !== "" && Number.isFinite(amount) && amount > 0 && Math.abs(cents(amount) - amount * 100) < 1e-6;
  const dateOk = /^\d{4}-\d{2}-\d{2}$/u.test(draft.paidOn) && !Number.isNaN(Date.parse(`${draft.paidOn}T00:00:00Z`)) && draft.paidOn <= today;
  return [
    ...(!amountOk ? ["amount" as const] : []),
    ...(amountOk && cents(amount) > cents(outstanding) ? ["tooMuch" as const] : []),
    ...(!dateOk ? ["date" as const] : []),
  ];
};
export const paymentInput = (draft: PaymentDraft): EnergyBillingPaymentInputDto =>
  ({ amount: Number(draft.amount.trim()), paidOn: draft.paidOn, method: draft.method.trim(), note: draft.note.trim() });

/** Amount issued, paid, still owed and overdue for a month's issued invoices, worked in cents. */
export const monthPaymentTotals = (invoices: readonly EnergyBillingInvoiceDto[]): { issued: number; paid: number; outstanding: number; overdue: number } => {
  const total = { issued: 0, paid: 0, outstanding: 0, overdue: 0 };
  for (const invoice of invoices) {
    if (invoice.status !== "issued" || !invoice.payment) continue;
    total.issued += cents(invoice.amount);
    total.paid += cents(invoice.payment.paid);
    total.outstanding += cents(invoice.payment.outstanding);
    if (invoice.payment.overdue) total.overdue += cents(invoice.payment.outstanding);
  }
  return { issued: total.issued / 100, paid: total.paid / 100, outstanding: total.outstanding / 100, overdue: total.overdue / 100 };
};

/** Where an invoice would be emailed: the tenant's current address, or the one it was prepared with if they were removed. */
export const invoiceEmailAddress = (invoice: EnergyBillingInvoiceDto, tenants: EnergyBillingOverviewDto["tenants"]): string | undefined => {
  const tenant = tenants.find((candidate) => candidate.id === invoice.tenantId);
  return tenant ? tenant.email || undefined : invoice.details.tenant?.email || undefined;
};

/** The last 12 months and any month with invoices, newest first; the default is last month. */
export const billingMonthChoices = (today: string, withInvoices: readonly string[]): { months: string[]; preferred: string } => {
  const [year, month] = today.split("-").map(Number);
  const recent = Array.from({ length: 13 }, (_, back) => new Date(Date.UTC(year!, month! - 1 - back, 1)).toISOString().slice(0, 7));
  const months = [...new Set([...recent, ...withInvoices])].sort((left, right) => right.localeCompare(left));
  return { months, preferred: recent[1]! };
};

export const meterNames = (picker: Picker): Map<string, string> =>
  new Map([...picker.groups.flatMap((group) => group.meters), ...picker.ungrouped].map((meter) => [meter.id, meter.name]));

export const readFileAsDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error ?? new Error("read failed"));
  reader.readAsDataURL(file);
});

/** A draft may be issued once the last day it covers is over at the site (the server refuses earlier). */
export const draftPeriodOver = (invoice: Pick<EnergyBillingInvoiceDto, "periodTo">, today: string): boolean => invoice.periodTo < today;

/** The first day a draft may be issued: the day after the last day it covers. */
export const draftIssueDay = (invoice: Pick<EnergyBillingInvoiceDto, "periodTo">): string =>
  new Date(Date.parse(`${invoice.periodTo}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Whether a saved draft no longer matches the month as it works out now (the server refuses to issue it). */
export const draftOutOfDate = (
  invoice: Pick<EnergyBillingInvoiceDto, "tenantId" | "amount" | "periodFrom" | "periodTo">,
  bills: ReadonlyArray<Pick<EnergyBillingTenantBillDto, "tenantId" | "amount" | "from" | "to">>,
): boolean => {
  const bill = bills.find(candidate => candidate.tenantId === invoice.tenantId);
  return !bill || bill.from !== invoice.periodFrom || bill.to !== invoice.periodTo || cents(bill.amount) !== cents(invoice.amount);
};

export type BillingMonthRow = { tenantId: string; bill?: EnergyBillingTenantBillDto; invoice?: EnergyBillingInvoiceDto };

/**
 * The month's table: one row per tenant billed now, then every draft or issued invoice whose tenant is no longer
 * billed this month (removed, or dates or room changed since), so an invoice never drops out of sight.
 */
export const billingMonthRows = (bills: readonly EnergyBillingTenantBillDto[], invoices: readonly EnergyBillingInvoiceDto[]): BillingMonthRow[] => {
  const live = invoices.filter(invoice => invoice.status !== "void");
  const billed = new Set(bills.map(bill => bill.tenantId));
  return [
    ...bills.map(bill => { const invoice = live.find(candidate => candidate.tenantId === bill.tenantId); return { tenantId: bill.tenantId, bill, ...(invoice ? { invoice } : {}) }; }),
    ...live.filter(invoice => !billed.has(invoice.tenantId)).map(invoice => ({ tenantId: invoice.tenantId, invoice })),
  ];
};

/** Which room or shared area already uses each meter, leaving out the place being edited. */
export const metersInUse = (places: ReadonlyArray<{ id: string; name: string; meterIds: readonly string[] }>, ownId?: string): Map<string, string> =>
  new Map(places.filter(place => place.id !== ownId).flatMap(place => place.meterIds.map(meterId => [meterId, place.name] as [string, string])));
