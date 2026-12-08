/** Tenant billing (Facility → Billing), as the energy API returns it. */

export type EnergyBillingPeakWindowDto = { days: string[]; from: string; to: string };

export type EnergyBillingSettingsDto = {
  projectId: string;
  monthlyDrafts: boolean;
  autoIssue: boolean;
  currency: string;
  pricePerKwh: number;
  peakPricePerKwh?: number;
  issuerName: string;
  issuerDetails: string;
  logoDataUrl?: string;
  invoicePrefix: string;
  nextInvoiceNumber: number;
  paymentTermsDays: number;
  paymentNote?: string;
  updatedAt?: string;
};

export type EnergyBillingSettingsInputDto = {
  monthlyDrafts: boolean;
  autoIssue: boolean;
  currency: string;
  pricePerKwh: number | null;
  peakPricePerKwh: number | null;
  issuerName: string;
  issuerDetails: string;
  logoDataUrl: string | null;
  invoicePrefix: string;
  paymentTermsDays: number;
  paymentNote: string;
};

export type EnergyBillingRoomDto = { id: string; name: string; beds: number; meterIds: string[] };
export type EnergyBillingRoomInputDto = { name: string; beds: number; meterIds: string[] };

export type EnergyBillingCommonAreaDto = { id: string; name: string; meterIds: string[]; roomIds: string[]; split: "per_bed" | "per_room" };
export type EnergyBillingCommonAreaInputDto = Omit<EnergyBillingCommonAreaDto, "id">;

export type EnergyBillingTenantDto = {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  roomId: string;
  beds: number;
  moveIn: string;
  moveOut?: string;
  allowanceKwhPerMonth?: number;
  pricePerKwh?: number;
  peakPricePerKwh?: number;
  note?: string;
};

export type EnergyBillingTenantInputDto = {
  name: string;
  email: string;
  phone: string;
  roomId: string;
  beds: number;
  moveIn: string;
  moveOut: string;
  allowanceKwhPerMonth: number | null;
  pricePerKwh: number | null;
  peakPricePerKwh: number | null;
  note: string;
};

export type EnergyBillingMonthSummaryDto = { key: string; drafts: number; issued: number; voided: number; issuedAmount: number };

export type EnergyBillingOverviewDto = {
  projectId: string;
  today: string;
  settings: EnergyBillingSettingsDto | null;
  defaults: { currency: string; pricePerKwh: number | null };
  sitePeakWindows: EnergyBillingPeakWindowDto[];
  rooms: EnergyBillingRoomDto[];
  commonAreas: EnergyBillingCommonAreaDto[];
  tenants: EnergyBillingTenantDto[];
  months: EnergyBillingMonthSummaryDto[];
  canEdit: boolean;
};

export type EnergyBillingKwhDto = { peak: number; offPeak: number };

export type EnergyBillingRateDto =
  | { kind: "flat"; pricePerKwh: number }
  | { kind: "time_of_day"; peakPricePerKwh: number; offPeakPricePerKwh: number };

export type EnergyBillingTenantBillDto = {
  tenantId: string;
  tenantName: string;
  roomId: string;
  from: string;
  to: string;
  days: number;
  finalBill: boolean;
  roomKwh: EnergyBillingKwhDto;
  commonAreas: Array<{ commonAreaId: string; name: string; kwh: EnergyBillingKwhDto }>;
  allowanceKwh: number;
  chargeableKwh: EnergyBillingKwhDto;
  rate: EnergyBillingRateDto;
  peakAmount: number;
  offPeakAmount: number;
  amount: number;
};

export type EnergyBillingReadingIssueDto = { meterId: string; places: string[]; missingDays: string[]; estimatedDays: string[] };

export type EnergyBillingInvoiceDto = {
  id: string;
  tenantId: string;
  periodKey: string;
  periodFrom: string;
  periodTo: string;
  status: "draft" | "issued" | "void";
  number?: string;
  issueDate?: string;
  dueDate?: string;
  currency: string;
  amount: number;
  details: {
    tenant?: { name: string; roomName: string };
    readingIssues?: EnergyBillingReadingIssueDto[];
    bill?: EnergyBillingTenantBillDto;
  };
};

export type EnergyBillingMonthDto = {
  month: { key: string; from: string; to: string };
  currency: string;
  peakWindows: EnergyBillingPeakWindowDto[];
  openDays: number;
  calculation: {
    bills: EnergyBillingTenantBillDto[];
    unbilled: Array<{ kind: "room" | "common_area"; id: string; name: string; kwh: number }>;
    readingIssues: EnergyBillingReadingIssueDto[];
    totalMeteredKwh: number;
    totalBilledKwh: number;
  };
  invoices: EnergyBillingInvoiceDto[];
};
