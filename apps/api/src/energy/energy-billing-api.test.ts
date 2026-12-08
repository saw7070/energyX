import { LocalDataGateway } from "@datafoundry/data-gateway";
import { createMetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ConfigApiContext } from "../routes/types.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import { handleEnergyApiRequest } from "./energy-api.js";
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
  months: Array<{ key: string; drafts: number; issued: number; voided: number; issuedAmount: number }>;
};
type Invoice = { id: string; tenantId: string; status: string; number?: string; amount: number; details: { tenant: { name: string } } };
type MonthView = {
  calculation: {
    bills: Array<{ tenantName: string; days: number; finalBill: boolean; roomKwh: { offPeak: number }; commonAreas: Array<{ kwh: { offPeak: number } }>; amount: number }>;
    unbilled: unknown[];
    readingIssues: Array<{ meterId: string; places: string[]; missingDays: string[] }>;
  };
  invoices: Invoice[];
};

describe("tenant billing API", () => {
  const previousDuckDb = process.env.ENERGYIQ_DUCKDB_PATH;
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
    expect(overview.months).toEqual([{ key: "2026-09", drafts: 0, issued: 3, voided: 1, issuedAmount: 648 }]);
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
});
