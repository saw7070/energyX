import { LocalDataGateway } from "@datafoundry/data-gateway";
import { createMetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MailMessage } from "../email/mail-delivery.js";
import type { ConfigApiContext } from "../routes/types.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import { handleEnergyApiRequest } from "./energy-api.js";
import { siteToday } from "./energy-billing.js";
import { createEnergyBillingWorker } from "./energy-billing-worker.js";
import { materializeTestProjectSnapshot } from "./energy-test-materialization.js";

/** The sample office (Singapore) with 0.25 kWh every 15 minutes on each meter (24 kWh a day) from 1 Sep to 9 Oct 2026. */
const PROJECT = "ngee-ann-polytechnic";
const ROOM_A_METER = "mapping-lvl-6-total-office-light-8";
const ROOM_B_METER = "mapping-lvl-7-total-office-light-17";
const KITCHEN_METER = "mapping-lvl-6-total-office-load-9";
const METERS = [
  [ROOM_A_METER, "l6-total-light"],
  [ROOM_B_METER, "l7-total-light"],
  [KITCHEN_METER, "l6-total-load"],
] as const;
const SHA = "c".repeat(64);
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const facts = () => {
  const rows = [];
  const start = Date.parse("2026-08-31T16:00:00.000Z");
  const end = Date.parse("2026-10-09T16:00:00.000Z");
  let row = 0;
  for (let at = start; at < end; at += 15 * 60_000) {
    for (const [meterPointId, scopeId] of METERS) {
      row += 1;
      rows.push({
        workspaceId: "default", projectId: PROJECT, importBatchId: "billing-fixture", resource: "electricity" as const,
        meterPointId, scopeId, sourceLabel: meterPointId, category: "load", meterRole: "total",
        intervalStart: new Date(at).toISOString(), intervalEnd: new Date(at + 15 * 60_000).toISOString(), elapsedMinutes: 15,
        activeEnergyKwh: row, previousActiveEnergyKwh: row - 1, rawDeltaKwh: 0.25, usageKwh: 0.25, averageKw: 1,
        qualityStatus: "ok", localDate: new Date(at + 8 * 3_600_000).toISOString().slice(0, 10), localHour: new Date(at + 8 * 3_600_000).getUTCHours(),
        dayType: "weekday", sourceFile: "fixture.xlsx", sourceSha256: SHA, sourceReadingKind: "interval_usage" as const,
      });
    }
  }
  return rows;
};

const request = (method: string, url = "/", body?: unknown): IncomingMessage => {
  const stream = new PassThrough() as PassThrough & IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = body === undefined ? {} : { "content-type": "application/json" };
  stream.end(body === undefined ? undefined : JSON.stringify(body));
  return stream;
};

type Overview = {
  settings: Record<string, unknown> | null;
  defaults: { currency: string; pricePerKwh: number | null };
  rooms: Array<{ id: string; name: string }>;
  commonAreas: Array<{ id: string }>;
  tenants: Array<{ id: string; name: string }>;
  months: Array<{ key: string; drafts: number; issued: number; voided: number; issuedAmount: number; paidAmount: number; outstandingAmount: number }>;
  outstanding: {
    totals: Array<{ currency: string; outstanding: number; overdue: number; invoices: number }>;
    tenants: Array<{ name: string; roomName: string; outstanding: number; overdue: number; invoices: number }>;
  };
  siteHolidaysOffPeak: boolean;
  emailMode: string;
};
type Payment = { id: string; amount: number; paidOn: string; method?: string };
type Invoice = {
  id: string; tenantId: string; status: string; number?: string; amount: number;
  details: { tenant: { name: string }; holidaysOffPeak?: boolean; offPeakHolidays?: string[] };
  payment?: { status: string; paid: number; outstanding: number; overdue: boolean; payments: Payment[] };
  email?: { status: string; mode: string; to: string; sentCount: number };
};
type EmailResult = {
  mode: string;
  sent: Array<{ tenantName: string; number?: string; to: string }>;
  noEmail: Array<{ tenantName: string }>;
  failed: unknown[];
  alreadySent: number;
};
type MonthView = {
  holidaysOffPeak: boolean;
  offPeakHolidays: string[];
  calculation: {
    bills: Array<{ tenantName: string; days: number; finalBill: boolean; roomKwh: { peak: number; offPeak: number }; commonAreas: Array<{ kwh: { offPeak: number } }>; amount: number }>;
    unbilled: unknown[];
    readingIssues: Array<{ meterId: string; places: string[]; missingDays: string[] }>;
  };
  invoices: Invoice[];
};
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;
const ALL_DAYS = { monday: [], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [], sunday: [] };

describe("tenant billing API", () => {
  const previousDuckDb = process.env.ENERGYIQ_DUCKDB_PATH;
  const previousMail = { delivery: process.env.AUTH_EMAIL_DELIVERY, outbox: process.env.ENERGYIQ_MAIL_OUTBOX_DIR };
  let root: string;
  let metadata: ReturnType<typeof createMetadataStore>;
  let context: Required<ConfigApiContext>;
  const call = (method: string, segments: string[], body?: unknown, query = "") =>
    handleEnergyApiRequest(request(method, `/api/v1/energy/${segments.join("/")}${query}`, body), segments, context);
  const data = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
  const billing = (...rest: string[]) => ["projects", PROJECT, "billing", ...rest];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "energy-billing-"));
    process.env.ENERGYIQ_DUCKDB_PATH = join(root, "energy.duckdb");
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
    ensureEnergyIqBootstrap(metadata);
    await materializeTestProjectSnapshot({
      metadataStore: metadata, databasePath: join(root, "energy.duckdb"), workspaceId: "default", projectId: PROJECT, timezone: "Asia/Singapore",
      batches: [{ importBatchId: "billing-fixture", sourceSha256: SHA, rawReadings: [], normalizedReadings: [], intervalFacts: facts(), qualityEvents: [] }],
    });
    context = { metadataStore: metadata, dataGateway: new LocalDataGateway(metadata), userId: "dev-user", workspaceId: "default" } as unknown as Required<ConfigApiContext>;
  }, 120_000);

  afterEach(() => {
    metadata.close();
    if (previousDuckDb === undefined) delete process.env.ENERGYIQ_DUCKDB_PATH;
    else process.env.ENERGYIQ_DUCKDB_PATH = previousDuckDb;
    if (previousMail.delivery === undefined) delete process.env.AUTH_EMAIL_DELIVERY;
    else process.env.AUTH_EMAIL_DELIVERY = previousMail.delivery;
    if (previousMail.outbox === undefined) delete process.env.ENERGYIQ_MAIL_OUTBOX_DIR;
    else process.env.ENERGYIQ_MAIL_OUTBOX_DIR = previousMail.outbox;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Two rooms (one with two beds), a kitchen they share by bed, and three tenants, one leaving on 15 September. */
  const setUpSite = async (settings: Record<string, unknown> = {}) => {
    expect((await call("PUT", billing("settings"), {
      currency: "SGD", pricePerKwh: 0.3, issuerName: "Sunrise Hostel Pte Ltd", issuerDetails: "1 Example Road\nSingapore 000001",
      logoDataUrl: PNG, ...settings,
    })).status).toBe(200);
    await call("POST", billing("rooms"), { name: "Room A", beds: 1, meterIds: [ROOM_A_METER] });
    await call("POST", billing("rooms"), { name: "Room B", beds: 2, meterIds: [ROOM_B_METER] });
    const { rooms } = data<Overview>(await call("GET", billing()));
    const [roomA, roomB] = rooms;
    await call("POST", billing("common-areas"), { name: "Kitchen", meterIds: [KITCHEN_METER], roomIds: [roomA!.id, roomB!.id], split: "per_bed" });
    await call("POST", billing("tenants"), { name: "Aisha", email: "aisha@example.com", roomId: roomA!.id, moveIn: "2026-08-01" });
    await call("POST", billing("tenants"), { name: "Ben", roomId: roomB!.id, moveIn: "2026-08-01" });
    const last = await call("POST", billing("tenants"), { name: "Chen", roomId: roomB!.id, moveIn: "2026-08-01", moveOut: "2026-09-15" });
    return data<Overview>(last);
  };

  it("works out a month from the readings, prepares, issues and voids invoices, and gives them as PDFs", async () => {
    const empty = data<Overview>(await call("GET", billing()));
    expect(empty).toMatchObject({ settings: null, defaults: { currency: "SGD" }, rooms: [], tenants: [], months: [] });
    expect((await call("GET", billing("months", "2026-09"))).status).toBe(400);

    const site = await setUpSite();
    expect(site.tenants.map((tenant) => tenant.name)).toEqual(["Aisha", "Ben", "Chen"]);

    const september = data<MonthView>(await call("GET", billing("months", "2026-09")));
    // Each meter used 24 kWh a day. Room B is shared by Ben and Chen until Chen leaves on the 15th; the kitchen is
    // shared by the three beds until then and by two after.
    expect(september.calculation.bills.map((bill) => [bill.tenantName, bill.days, bill.finalBill, bill.roomKwh.offPeak, bill.commonAreas[0]!.kwh.offPeak, bill.amount]))
      .toEqual([
        ["Aisha", 30, false, 720, 300, 306],
        ["Ben", 30, false, 540, 300, 252],
        ["Chen", 15, true, 180, 120, 90],
      ]);
    expect(september.calculation.unbilled).toEqual([]);
    expect(september.calculation.readingIssues).toEqual([]);
    expect(september.invoices).toEqual([]);

    // Readings stop on 9 October: the rest of the month is listed as missing for every billed meter.
    const october = data<MonthView>(await call("GET", billing("months", "2026-10")));
    expect(october.calculation.readingIssues.map((issue) => [issue.meterId, issue.places, issue.missingDays.length])).toEqual([
      [ROOM_A_METER, ["Room A"], 22],
      [ROOM_B_METER, ["Room B"], 22],
      [KITCHEN_METER, ["Kitchen"], 22],
    ]);

    const prepared = data<MonthView>(await call("POST", billing("months", "2026-09", "prepare")));
    expect(prepared.invoices.map((invoice) => [invoice.details.tenant.name, invoice.status, invoice.amount])).toEqual([
      ["Aisha", "draft", 306], ["Ben", "draft", 252], ["Chen", "draft", 90],
    ]);
    const draftPdf = await call("GET", billing("invoices", prepared.invoices[0]!.id, "pdf"));
    expect((draftPdf.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await call("GET", billing("months", "2026-09", "pdf"))).status).toBe(404);

    const issued = data<{ invoices: Invoice[] }>(await call("POST", billing("months", "2026-09", "issue"), {}));
    expect(issued.invoices.map((invoice) => [invoice.details.tenant.name, invoice.status, invoice.number])).toEqual([
      ["Aisha", "issued", "INV-00001"], ["Ben", "issued", "INV-00002"], ["Chen", "issued", "INV-00003"],
    ]);
    const invoicePdf = await call("GET", billing("invoices", issued.invoices[1]!.id, "pdf"));
    expect(invoicePdf.headers).toMatchObject({ "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=\"Invoice-INV-00002.pdf\"" });
    const monthPdf = await call("GET", billing("months", "2026-09", "pdf"));
    expect((monthPdf.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");

    // Preparing again leaves issued invoices alone; a voided one can be prepared again and gets the next number.
    expect(data<MonthView>(await call("POST", billing("months", "2026-09", "prepare"))).invoices.every((invoice) => invoice.status === "issued")).toBe(true);
    await call("POST", billing("invoices", issued.invoices[2]!.id, "void"));
    const redone = data<MonthView>(await call("POST", billing("months", "2026-09", "prepare")));
    const chenDraft = redone.invoices.find((invoice) => invoice.status === "draft")!;
    expect(chenDraft.details.tenant.name).toBe("Chen");
    const reissued = data<{ invoices: Invoice[] }>(await call("POST", billing("months", "2026-09", "issue"), { invoiceIds: [chenDraft.id] }));
    expect(reissued.invoices.find((invoice) => invoice.id === chenDraft.id)?.number).toBe("INV-00004");

    const overview = data<Overview>(await call("GET", billing()));
    expect(overview.months).toEqual([{ key: "2026-09", drafts: 0, issued: 3, voided: 1, issuedAmount: 648, paidAmount: 0, outstandingAmount: 648 }]);
  }, 120_000);

  it("issues only drafts whose days are over and that still match the readings and settings", async () => {
    await setUpSite();
    const prepared = data<MonthView>(await call("POST", billing("months", "2026-09", "prepare")));
    expect(prepared.invoices.map((invoice) => invoice.amount)).toEqual([306, 252, 90]);

    // The price changes after the drafts were prepared: what would be issued is no longer what the month works out to.
    await call("PUT", billing("settings"), { currency: "SGD", pricePerKwh: 0.4, issuerName: "Sunrise Hostel Pte Ltd", issuerDetails: "1 Example Road" });
    const stale = await call("POST", billing("months", "2026-09", "issue"), {});
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).toContain("ENERGYIQ_BILLING_DRAFTS_CHANGED_CONFLICT");
    expect(data<MonthView>(await call("GET", billing("months", "2026-09"))).invoices.every((invoice) => invoice.status === "draft")).toBe(true);
    const again = data<MonthView>(await call("POST", billing("months", "2026-09", "prepare")));
    expect(again.invoices.map((invoice) => invoice.amount)).toEqual([408, 336, 120]);

    // A tenant removed after preparing takes their draft along; one whose dates changed leaves a draft that no longer fits.
    const { tenants } = data<Overview>(await call("GET", billing()));
    const chen = tenants.find((tenant) => tenant.name === "Chen")!;
    await call("PUT", billing("tenants", chen.id), { ...chen, moveOut: "2026-09-20" });
    expect((await call("POST", billing("months", "2026-09", "issue"), {})).status).toBe(409);
    await call("POST", billing("months", "2026-09", "prepare"));
    const issued = data<{ invoices: Invoice[] }>(await call("POST", billing("months", "2026-09", "issue"), {}));
    expect(issued.invoices.map((invoice) => [invoice.details.tenant.name, invoice.status])).toEqual([["Aisha", "issued"], ["Ben", "issued"], ["Chen", "issued"]]);

    // An issued invoice stays in its month when the tenant is removed afterwards.
    await call("DELETE", billing("tenants", chen.id));
    const afterRemoval = data<MonthView>(await call("GET", billing("months", "2026-09")));
    expect(afterRemoval.calculation.bills.map((bill) => bill.tenantName)).toEqual(["Aisha", "Ben"]);
    expect(afterRemoval.invoices.map((invoice) => [invoice.details.tenant.name, invoice.status])).toEqual([["Aisha", "issued"], ["Ben", "issued"], ["Chen", "issued"]]);

    // This month is still running: its drafts cannot be issued, whether asked for the month or by id.
    const thisMonth = siteToday("Asia/Singapore").slice(0, 7);
    const running = data<MonthView>(await call("POST", billing("months", thisMonth, "prepare")));
    expect(running.invoices.map((invoice) => invoice.status)).toEqual(["draft", "draft"]);
    for (const body of [{}, { invoiceIds: [running.invoices[0]!.id] }]) {
      const refused = await call("POST", billing("months", thisMonth, "issue"), body);
      expect(refused.status).toBe(409);
      expect(JSON.stringify(refused.body)).toContain("ENERGYIQ_BILLING_PERIOD_OPEN_CONFLICT");
    }
    expect(data<MonthView>(await call("GET", billing("months", thisMonth))).invoices.every((invoice) => invoice.status === "draft")).toBe(true);
  }, 120_000);

  it("records payments, shows what each tenant still owes, and keeps money off void invoices", async () => {
    await setUpSite();
    const today = siteToday("Asia/Singapore");
    await call("POST", billing("months", "2026-09", "prepare"));
    const issued = data<{ invoices: Invoice[] }>(await call("POST", billing("months", "2026-09", "issue"), {})).invoices;
    const [aisha, ben, chen] = issued;
    expect(issued.map((invoice) => invoice.payment?.status)).toEqual(["unpaid", "unpaid", "unpaid"]);

    const pay = (invoice: Invoice, body: Record<string, unknown>) => call("POST", billing("invoices", invoice.id, "payments"), body);
    const afterFirst = data<{ invoices: Invoice[] }>(await pay(aisha!, { amount: 100, paidOn: today, method: "Bank transfer 1234" })).invoices;
    expect(afterFirst[0]!.payment).toMatchObject({ status: "part_paid", paid: 100, outstanding: 206, overdue: false, payments: [{ amount: 100, paidOn: today, method: "Bank transfer 1234" }] });
    // Never more than is owed, never in the future.
    expect((await pay(aisha!, { amount: 206.01, paidOn: today })).status).toBe(400);
    expect((await pay(aisha!, { amount: 1, paidOn: "2999-01-01" })).status).toBe(400);
    const afterSecond = data<{ invoices: Invoice[] }>(await pay(aisha!, { amount: "206", paidOn: today })).invoices;
    expect(afterSecond[0]!.payment).toMatchObject({ status: "paid", paid: 306, outstanding: 0 });
    // The issued invoice itself is unchanged.
    expect({ ...afterSecond[0], payment: undefined, email: undefined }).toEqual({ ...aisha, payment: undefined, email: undefined });
    const benPaid = data<{ invoices: Invoice[] }>(await pay(ben!, { amount: 52, paidOn: today })).invoices[1]!;

    const overview = data<Overview>(await call("GET", billing()));
    expect(overview.months[0]).toMatchObject({ issuedAmount: 648, paidAmount: 358, outstandingAmount: 290 });
    expect(overview.outstanding.totals).toEqual([{ currency: "SGD", outstanding: 290, overdue: 0, invoices: 2 }]);
    expect(overview.outstanding.tenants.map((tenant) => [tenant.name, tenant.roomName, tenant.outstanding, tenant.invoices])).toEqual([
      ["Ben", "Room B", 200, 1], ["Chen", "Room B", 90, 1],
    ]);

    // Money stays on record: an invoice with payments is not voided until they are removed.
    expect((await call("POST", billing("invoices", ben!.id, "void"))).status).toBe(409);
    const benPayment = benPaid.payment!.payments[0]!.id;
    expect((await call("DELETE", billing("invoices", aisha!.id, "payments", benPayment))).status).toBe(404);
    const removed = data<{ invoices: Invoice[] }>(await call("DELETE", billing("invoices", ben!.id, "payments", benPayment))).invoices;
    expect(removed[1]!.payment).toMatchObject({ status: "unpaid", paid: 0, outstanding: 252 });
    expect((await call("POST", billing("invoices", ben!.id, "void"))).status).toBe(200);
    // Void invoices and drafts take no payments.
    expect((await pay(ben!, { amount: 1, paidOn: today })).status).toBe(409);
    const redone = data<MonthView>(await call("POST", billing("months", "2026-09", "prepare"))).invoices;
    const benDraft = redone.find((invoice) => invoice.status === "draft")!;
    expect(benDraft.payment).toBeUndefined();
    expect((await pay(benDraft, { amount: 1, paidOn: today })).status).toBe(409);
    expect(data<Overview>(await call("GET", billing())).outstanding.tenants.map((tenant) => tenant.name)).toEqual(["Chen"]);
    expect(chen!.number).toBe("INV-00003");
  }, 120_000);

  it("charges use on the site's public holidays off-peak when its rate says so", async () => {
    await setUpSite({ peakPricePerKwh: 0.5 });
    const policy = metadata.energyIq.operationalPolicy;
    const tariff = (version: string, holidaysOffPeak: boolean) => policy.publishTariffSchedule({
      version_id: version, project_id: PROJECT, published_by: "dev-user", activate: true,
      entries: [{
        id: "billing-tou", owner: { kind: "project" }, effective_from: "2026-01-01T00:00:00+08:00", currency: "SGD", rate_per_kwh: 0.25,
        time_of_use: { peak_rate_per_kwh: 0.35, peak_windows: [{ days: [...WEEKDAYS], from: "09:00", to: "18:00" }], holidays_off_peak: holidaysOffPeak },
      }],
    });
    tariff("billing-tou-v1", true);
    policy.publishOperatingCalendar({
      version_id: "billing-calendar-v1", project_id: PROJECT, published_by: "dev-user", activate: true,
      entries: [{
        id: "billing-calendar", owner: { kind: "project" }, effective_from: "2026-01-01", weekly: ALL_DAYS,
        exceptions: [{ date: "2026-09-14", operating: [], label: "Made-up Day", classification: "public_holiday" }],
      }],
    });
    expect(data<Overview>(await call("GET", billing())).siteHolidaysOffPeak).toBe(true);

    // 22 weekdays in September 2026 with 9 peak hours of 1 kWh each; Monday 14 September is a holiday.
    const september = data<MonthView>(await call("GET", billing("months", "2026-09")));
    expect(september).toMatchObject({ holidaysOffPeak: true, offPeakHolidays: ["2026-09-14"] });
    expect(september.calculation.bills[0]).toMatchObject({ tenantName: "Aisha", roomKwh: { peak: 189, offPeak: 531 } });

    const prepared = data<MonthView>(await call("POST", billing("months", "2026-09", "prepare"))).invoices;
    expect(prepared.map((invoice) => [invoice.details.tenant.name, invoice.details.holidaysOffPeak, invoice.details.offPeakHolidays])).toEqual([
      ["Aisha", true, ["2026-09-14"]], ["Ben", true, ["2026-09-14"]], ["Chen", true, ["2026-09-14"]],
    ]);
    expect(((await call("GET", billing("invoices", prepared[0]!.id, "pdf"))).body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");

    // Without it, the holiday's peak hours are peak like any other Monday.
    tariff("billing-tou-v2", false);
    const plain = data<MonthView>(await call("GET", billing("months", "2026-09")));
    expect(plain).toMatchObject({ holidaysOffPeak: false, offPeakHolidays: [] });
    expect(plain.calculation.bills[0]!.roomKwh).toEqual({ peak: 198, offPeak: 522 });
  }, 120_000);

  it("emails issued invoices to tenants with an address, when issued and on request, as the server's mail allows", async () => {
    const outbox = join(root, "outbox");
    process.env.AUTH_EMAIL_DELIVERY = "test";
    process.env.ENERGYIQ_MAIL_OUTBOX_DIR = outbox;
    await setUpSite({ emailOnIssue: true });
    expect(data<Overview>(await call("GET", billing()))).toMatchObject({ emailMode: "test", settings: { emailOnIssue: true } });
    await call("POST", billing("months", "2026-09", "prepare"));
    const issued = data<{ invoices: Invoice[]; email: EmailResult }>(await call("POST", billing("months", "2026-09", "issue"), {}));
    // Only Aisha has an email address; Ben and Chen are listed so someone can give them their invoice.
    expect(issued.email).toEqual({
      mode: "test",
      sent: [{ invoiceId: issued.invoices[0]!.id, number: "INV-00001", tenantName: "Aisha", to: "aisha@example.com" }],
      noEmail: [{ invoiceId: issued.invoices[1]!.id, number: "INV-00002", tenantName: "Ben" }, { invoiceId: issued.invoices[2]!.id, number: "INV-00003", tenantName: "Chen" }],
      failed: [],
      alreadySent: 0,
    });
    expect(issued.invoices[0]!.email).toMatchObject({ status: "sent", mode: "test", to: "aisha@example.com", sentCount: 1 });
    expect(issued.invoices[1]!.email).toBeUndefined();
    const saved = readdirSync(outbox);
    expect(saved).toHaveLength(1);
    const message = JSON.parse(readFileSync(join(outbox, saved[0]!, "message.json"), "utf8")) as Record<string, unknown>;
    expect(message).toMatchObject({
      fromName: "Sunrise Hostel Pte Ltd",
      to: ["aisha@example.com"],
      subject: "Invoice INV-00001 from Sunrise Hostel Pte Ltd: electricity, September 2026",
      attachments: [{ filename: "Invoice-INV-00001.pdf", contentType: "application/pdf" }],
    });
    expect(message.text).toContain("Amount: SGD 306.00");

    // Pressing Email sends it again; "Email all" sends every issued invoice with an address.
    const again = data<{ invoices: Invoice[]; email: EmailResult }>(await call("POST", billing("invoices", issued.invoices[0]!.id, "email")));
    expect(again.email.sent.map((sent) => sent.to)).toEqual(["aisha@example.com"]);
    expect(again.invoices[0]!.email?.sentCount).toBe(2);
    const all = data<{ invoices: Invoice[]; email: EmailResult }>(await call("POST", billing("months", "2026-09", "email")));
    expect([all.email.sent.length, all.email.noEmail.map((item) => item.tenantName)]).toEqual([1, ["Ben", "Chen"]]);
    expect(all.invoices.map((invoice) => invoice.email?.sentCount ?? 0)).toEqual([3, 0, 0]);

    // With no email set up, the server says so rather than pretending.
    delete process.env.AUTH_EMAIL_DELIVERY;
    expect(data<Overview>(await call("GET", billing())).emailMode).toBe("off");
    expect((await call("POST", billing("invoices", issued.invoices[0]!.id, "email"))).status).toBe(409);
  }, 120_000);

  it("checks what it is given, and keeps billing to people who may change the site", async () => {
    await setUpSite();
    expect((await call("POST", billing("tenants"), { name: "Dan", roomId: "nope", moveIn: "2026-09-01" })).status).toBe(400);
    expect((await call("PUT", billing("settings"), { currency: "SGD", issuerName: "X" })).status).toBe(400);
    const { rooms } = data<Overview>(await call("GET", billing()));
    expect((await call("DELETE", billing("rooms", rooms[0]!.id))).status).toBe(409);
    expect((await call("GET", billing("invoices", "missing", "pdf"))).status).toBe(404);

    metadata.users.createPasswordUser({ id: "outsider", email: "outsider@example.test", display_name: "Outsider" });
    context = { ...context, userId: "outsider" };
    expect((await call("GET", billing())).status).toBe(403);
  }, 120_000);

  it("prepares last month's invoices on the 1st for sites that ask, issuing those with complete readings", async () => {
    await setUpSite({ monthlyDrafts: true, autoIssue: true });
    let now = new Date("2026-10-01T00:30:00.000Z"); // 08:30 on 1 October in Singapore
    const worker = createEnergyBillingWorker({ metadataStore: metadata, fallbackReaderUserId: "dev-user", now: () => now });
    await worker.runOnce();
    const september = metadata.energyIq.billing.listInvoices(PROJECT, "2026-09");
    expect(september.map((invoice) => [invoice.status, invoice.number])).toEqual([
      ["issued", "INV-00001"], ["issued", "INV-00002"], ["issued", "INV-00003"],
    ]);
    expect(metadata.energyIq.billing.findRun(PROJECT, "2026-09")?.outcome).toBe("prepared:3;issued:3");
    // Once a month: the next hour does nothing.
    now = new Date("2026-10-01T01:30:00.000Z");
    await worker.runOnce();
    expect(metadata.energyIq.billing.listInvoices(PROJECT, "2026-09")).toHaveLength(3);
  }, 120_000);

  it("emails the invoices it issues on the 1st when the site asks, once", async () => {
    await setUpSite({ monthlyDrafts: true, autoIssue: true, emailOnIssue: true });
    const sent: MailMessage[] = [];
    const delivery = { mode: "smtp" as const, send: async (message: MailMessage) => { sent.push(message); } };
    const worker = createEnergyBillingWorker({ metadataStore: metadata, fallbackReaderUserId: "dev-user", now: () => new Date("2026-10-01T00:30:00.000Z"), delivery });
    await worker.runOnce();
    expect(sent.map((message) => [message.to, message.fromName, message.attachments?.[0]?.filename])).toEqual([
      [["aisha@example.com"], "Sunrise Hostel Pte Ltd", "Invoice-INV-00001.pdf"],
    ]);
    expect(metadata.energyIq.billing.findRun(PROJECT, "2026-09")?.outcome).toBe("prepared:3;issued:3;emailed:1");
    await worker.runOnce();
    expect(sent).toHaveLength(1);
  }, 120_000);
});
