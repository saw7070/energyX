import type { EnergyIqBillingInvoice } from "@datafoundry/metadata";
import { extractText, getDocumentProxy } from "unpdf";
import { describe, expect, it } from "vitest";

import { renderBillingInvoicesPdf } from "./energy-billing-pdf.js";

const invoice = (tenant: { name: string; roomName: string }, issuer: { name: string; details: string }, paymentNote: string): EnergyIqBillingInvoice => ({
  id: "inv-1",
  projectId: "p-hostel",
  tenantId: "t-1",
  periodKey: "2026-11",
  periodFrom: "2026-11-01",
  periodTo: "2026-11-30",
  status: "issued",
  number: "SH-00012",
  issueDate: "2026-11-30",
  dueDate: "2026-12-14",
  currency: "MYR",
  amount: 48.21,
  createdAt: "2026-11-30T01:00:00.000Z",
  details: {
    siteName: "Sample Hostel",
    issuer,
    tenant: { ...tenant, email: "tenant@example.com", beds: 2 },
    bill: {
      from: "2026-11-01", to: "2026-11-30", days: 30, finalBill: false,
      roomKwh: { peak: 98.4, offPeak: 61.2 },
      commonAreas: [{ name: "Level 12 corridor", kwh: { peak: 6.1, offPeak: 4.3 } }],
      allowanceKwh: 20,
      chargeableKwh: { peak: 98.6, offPeak: 61.4 },
      rate: { kind: "time_of_day", peakPricePerKwh: 0.33, offPeakPricePerKwh: 0.28 },
      peakAmount: 31.55, offPeakAmount: 16.66, amount: 48.21,
    },
    peakWindows: [{ days: ["monday", "tuesday", "wednesday", "thursday", "friday"], from: "08:00", to: "22:00" }],
    holidaysOffPeak: false,
    readingIssues: [],
    paymentNote,
  },
});

const textOf = async (pdf: Buffer): Promise<string> => {
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(pdf)), { mergePages: true });
  return text;
};

describe("tenant invoice PDF", () => {
  it("prints Chinese tenant, room, issuer and note text in the bundled font", async () => {
    const pdf = await renderBillingInvoicesPdf([invoice(
      { name: "陈伟明", roomName: "房间 12-04" },
      { name: "新山宿舍 Sdn Bhd", details: "12 Jalan Contoh\n新山 80000" },
      "请于到期日前付款。Please pay by the due date.",
    )]);

    const text = await textOf(pdf);
    for (const expected of ["陈伟明", "房间 12-04: your share", "新山宿舍 Sdn Bhd", "新山 80000", "请于到期日前付款。", "Total due", "MYR 48.21"]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain("?");
    expect(pdf.toString("latin1")).toContain("NotoSansSC");
  });

  it("embeds no extra font for an invoice without Chinese", async () => {
    const pdf = await renderBillingInvoicesPdf([invoice(
      { name: "Aisha Rahman", roomName: "Room 12-04" },
      { name: "Sunrise Hostel Pte Ltd", details: "12 Example Road" },
      "",
    )]);

    expect(await textOf(pdf)).toContain("Aisha Rahman");
    expect(pdf.toString("latin1")).not.toContain("NotoSansSC");
  });
});
