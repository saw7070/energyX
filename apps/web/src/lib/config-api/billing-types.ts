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
  emailOnIssue: boolean;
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
  emailOnIssue: boolean;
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

export type EnergyBillingMonthSummaryDto = {
  key: string;
  drafts: number;
  issued: number;
  voided: number;
  issuedAmount: number;
  paidAmount: number;
  outstandingAmount: number;
};

/** How email leaves the server: "test" only saves messages on the server; "off" means email is not set up. */
export type EnergyBillingEmailModeDto = "smtp" | "test" | "off";

/** Everything still owed on the site's issued invoices. */
export type EnergyBillingOutstandingDto = {
  totals: Array<{ currency: string; outstanding: number; overdue: number; invoices: number }>;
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

export type EnergyBillingOverviewDto = {
  projectId: string;
  today: string;
  settings: EnergyBillingSettingsDto | null;
  defaults: { currency: string; pricePerKwh: number | null };
  sitePeakWindows: EnergyBillingPeakWindowDto[];
  /** The site's rate makes public holidays off-peak all day. */
  siteHolidaysOffPeak: boolean;
  rooms: EnergyBillingRoomDto[];
  commonAreas: EnergyBillingCommonAreaDto[];
  tenants: EnergyBillingTenantDto[];
  months: EnergyBillingMonthSummaryDto[];
  outstanding: EnergyBillingOutstandingDto;
  emailMode: EnergyBillingEmailModeDto;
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

export type EnergyBillingPaymentDto = {
  id: string;
  invoiceId: string;
  amount: number;
  paidOn: string;
  method?: string;
  note?: string;
  recordedBy: string;
  recordedAt: string;
};

export type EnergyBillingPaymentInputDto = { amount: number; paidOn: string; method: string; note: string };

/** What has been paid on an issued invoice. */
export type EnergyBillingInvoicePaymentDto = {
  status: "unpaid" | "part_paid" | "paid";
  paid: number;
  outstanding: number;
  overdue: boolean;
  payments: EnergyBillingPaymentDto[];
};

/** The latest attempt to email an invoice; "test" means it was only saved on the server. */
export type EnergyBillingInvoiceEmailDto = {
  status: "sent" | "failed";
  mode: "smtp" | "test";
  to: string;
  sentAt: string;
  error?: string;
  sentCount: number;
};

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
    tenant?: { name: string; roomName: string; email?: string };
    readingIssues?: EnergyBillingReadingIssueDto[];
    bill?: EnergyBillingTenantBillDto;
    holidaysOffPeak?: boolean;
    offPeakHolidays?: string[];
  };
  payment?: EnergyBillingInvoicePaymentDto;
  email?: EnergyBillingInvoiceEmailDto;
};

/** What happened when invoices were emailed. */
export type EnergyBillingEmailResultDto = {
  mode: EnergyBillingEmailModeDto;
  sent: Array<{ invoiceId: string; number?: string; tenantName: string; to: string }>;
  noEmail: Array<{ invoiceId: string; number?: string; tenantName: string }>;
  failed: Array<{ invoiceId: string; number?: string; tenantName: string; error: string }>;
  alreadySent: number;
};

export type EnergyBillingMonthDto = {
  month: { key: string; from: string; to: string };
  currency: string;
  peakWindows: EnergyBillingPeakWindowDto[];
  /** Public holidays are charged off-peak all day this month; offPeakHolidays are the month's holidays. */
  holidaysOffPeak: boolean;
  offPeakHolidays: string[];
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
