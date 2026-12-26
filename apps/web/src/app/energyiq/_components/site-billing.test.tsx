/** @vitest-environment happy-dom */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configApi, ConfigApiError, type EnergyBillingInvoiceDto, type EnergyBillingMonthDto, type EnergyBillingOverviewDto } from "../../../lib/config-api";
import { SiteBillingView } from "./site-billing";
import {
  billingMonthChoices, billingMonthRows, draftIssueDay, draftOutOfDate, draftPeriodOver, metersInUse, monthPaymentTotals, paymentDraft, paymentInput, paymentProblems, settingsDraft, settingsInput, settingsProblems, tenantDraft, tenantProblems,
} from "./site-billing-model";
import { pickerFrom } from "./site-changes-model";

beforeEach(() => {
  vi.stubGlobal("React", React);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.innerHTML = ""; });

// A made-up hostel: two rooms, a shared kitchen, three tenants.
const picker = pickerFrom({
  locations: [{ id: "site", name: "Sunrise Hostel", parentId: null }, { id: "l1", name: "Level 1", parentId: "site" }],
  meters: [{ id: "m-a", name: "Room A meter", locationId: "l1" }, { id: "m-b", name: "Room B meter", locationId: "l1" }, { id: "m-k", name: "Kitchen meter", locationId: "l1" }, { id: "m-s", name: "Spare meter", locationId: "l1" }],
});
const overview: EnergyBillingOverviewDto = {
  projectId: "hostel",
  today: "2026-12-08",
  settings: {
    projectId: "hostel", monthlyDrafts: true, autoIssue: false, currency: "SGD", pricePerKwh: 0.3, issuerName: "Sunrise Hostel Pte Ltd",
    issuerDetails: "1 Example Road", invoicePrefix: "SR-", nextInvoiceNumber: 12, paymentTermsDays: 14, emailOnIssue: false,
  },
  defaults: { currency: "SGD", pricePerKwh: 0.29 },
  sitePeakWindows: [],
  siteHolidaysOffPeak: false,
  rooms: [{ id: "ra", name: "Room A", beds: 1, meterIds: ["m-a"] }, { id: "rb", name: "Room B", beds: 2, meterIds: ["m-b"] }],
  commonAreas: [{ id: "k", name: "Kitchen", meterIds: ["m-k"], roomIds: ["ra", "rb"], split: "per_bed" }],
  tenants: [
    { id: "t1", name: "Aisha", roomId: "ra", beds: 1, moveIn: "2026-08-01", email: "aisha@example.com", allowanceKwhPerMonth: 200 },
    { id: "t2", name: "Ben", roomId: "rb", beds: 1, moveIn: "2026-08-01" },
    { id: "t3", name: "Chen", roomId: "rb", beds: 1, moveIn: "2026-08-01", moveOut: "2026-11-15" },
  ],
  months: [{ key: "2026-10", drafts: 0, issued: 3, voided: 0, issuedAmount: 640, paidAmount: 640, outstandingAmount: 0 }],
  outstanding: { totals: [], tenants: [] },
  emailMode: "smtp",
  canEdit: true,
};
const kwh = (offPeak: number) => ({ peak: 0, offPeak });
const bill = (tenantId: string, tenantName: string, days: number, charged: number, amount: number, finalBill = false) => ({
  tenantId, tenantName, roomId: "ra", from: "2026-11-01", to: "2026-11-30", days, finalBill, roomKwh: kwh(charged), commonAreas: [],
  allowanceKwh: 0, chargeableKwh: kwh(charged), rate: { kind: "flat" as const, pricePerKwh: 0.3 }, peakAmount: 0, offPeakAmount: amount, amount,
});
const november: EnergyBillingMonthDto = {
  month: { key: "2026-11", from: "2026-11-01", to: "2026-11-30" },
  currency: "SGD",
  peakWindows: [],
  holidaysOffPeak: false,
  offPeakHolidays: [],
  openDays: 0,
  calculation: {
    bills: [bill("t1", "Aisha", 30, 820, 246), bill("t2", "Ben", 30, 840, 252), bill("t3", "Chen", 15, 300, 90, true)],
    unbilled: [],
    readingIssues: [{ meterId: "m-k", places: ["Kitchen"], missingDays: ["2026-11-29", "2026-11-30"], estimatedDays: [] }],
    totalMeteredKwh: 2160,
    totalBilledKwh: 1960,
  },
  invoices: [
    { id: "i1", tenantId: "t1", periodKey: "2026-11", periodFrom: "2026-11-01", periodTo: "2026-11-30", status: "issued", number: "SR-00011", currency: "SGD", amount: 246, details: {} },
    { id: "i2", tenantId: "t2", periodKey: "2026-11", periodFrom: "2026-11-01", periodTo: "2026-11-30", status: "draft", currency: "SGD", amount: 252, details: {} },
  ],
};
const payment = { id: "p1", invoiceId: "i1", amount: 100, paidOn: "2026-12-03", method: "Bank transfer 8812", recordedBy: "user-1", recordedAt: "2026-12-03T02:00:00.000Z" };
/** November with both invoices issued: Aisha part paid and overdue, emailed once; Ben unpaid, with no email address. */
const issuedAisha: EnergyBillingInvoiceDto = {
  ...november.invoices[0]!, dueDate: "2026-12-05", details: { tenant: { name: "Aisha", roomName: "Room A" } },
  payment: { status: "part_paid", paid: 100, outstanding: 146, overdue: true, payments: [payment] },
  email: { status: "sent", mode: "smtp", to: "aisha@example.com", sentAt: "2026-12-01T12:00:00.000Z", sentCount: 1 },
};
const issuedBen: EnergyBillingInvoiceDto = {
  ...november.invoices[1]!, status: "issued", number: "SR-00012", dueDate: "2026-12-15", details: { tenant: { name: "Ben", roomName: "Room B" } },
  payment: { status: "unpaid", paid: 0, outstanding: 252, overdue: false, payments: [] },
};
const paidNovember: EnergyBillingMonthDto = { ...november, invoices: [issuedAisha, issuedBen] };

async function render(data: EnergyBillingOverviewDto = overview) {
  // The Invoices section opens on last month; tests that look at it give their own month.
  if (!vi.isMockFunction(configApi.getEnergyBillingMonth)) vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue({ ...november, invoices: [] });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onChange = vi.fn();
  await act(async () => root.render(<SiteBillingView projectId="hostel" data={data} picker={picker} onChange={onChange} />));
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label || item.getAttribute("aria-label") === label) as HTMLButtonElement | undefined;
  const click = async (label: string) => { await act(async () => button(label)!.click()); };
  const field = (label: string) => Array.from(host.querySelectorAll("label")).find(item => item.querySelector("span")?.textContent === label)
    ?.querySelector("input, select, textarea") as HTMLInputElement;
  const type = async (label: string, value: string) => {
    const input = field(label);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const submit = async () => { await act(async () => host.querySelector("form")!.requestSubmit()); };
  return { host, onChange, button, click, field, type, submit, unmount: () => act(async () => root.unmount()) };
}

describe("Facility → Billing", () => {
  it("starts a site with no billing at Settings, filled with its rate's currency and price", async () => {
    const view = await render({ ...overview, settings: null, rooms: [], commonAreas: [], tenants: [], months: [] });
    expect(view.host.textContent).toContain("Who bills, and at what price");
    expect(view.field("Currency").value).toBe("SGD");
    expect(view.field("Price per kWh").value).toBe("0.29");
    await view.submit();
    expect(view.host.textContent).toContain("Enter the company name.");
    await view.click("Rooms");
    expect(view.host.textContent).toContain("Start with Settings");
    await view.unmount();
  });

  it("works out a month: each tenant's days, kWh and amount, their invoice, and the readings to check first", async () => {
    vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue(november);
    const view = await render();
    await act(async () => { await Promise.resolve(); });
    const text = view.host.textContent ?? "";
    expect(configApi.getEnergyBillingMonth).toHaveBeenCalledWith("hostel", "2026-11");
    expect(text).toContain("2,160 kWh metered · 1,960 kWh billed");
    expect(text).toContain("Kitchen meter (Kitchen): no readings on 2 days");
    const rows = Array.from(view.host.querySelectorAll("tbody tr")).map(row => Array.from(row.querySelectorAll("td")).slice(0, 6).map(cell => cell.textContent));
    expect(rows).toEqual([
      ["Aisha", "30", "820", "SGD 246.00", "SR-00011", ""],
      ["Ben", "30", "840", "SGD 252.00", "Draft", ""],
      ["ChenFinal bill", "15", "300", "SGD 90.00", "Not prepared", ""],
    ]);
    expect(view.button("Issue 1 draft")).toBeDefined();
    expect(view.button("Download issued invoices (PDF)")).toBeDefined();

    vi.spyOn(configApi, "issueEnergyBillingInvoices").mockResolvedValue({ invoices: november.invoices.map(invoice => ({ ...invoice, status: "issued" as const, number: invoice.number ?? "SR-00012" })) });
    await view.click("Issue 1 draft");
    expect(view.host.textContent).toContain("check the list above first");
    const dialogButtons = Array.from(view.host.querySelectorAll("dialog button"));
    await act(async () => (dialogButtons.find(item => item.textContent === "Issue 1 draft") as HTMLButtonElement).click());
    expect(configApi.issueEnergyBillingInvoices).toHaveBeenCalledWith("hostel", "2026-11");
    expect(view.host.textContent).toContain("Invoices issued.");
    expect(view.host.textContent).toContain("SR-00012");
    await view.unmount();
  });

  it("keeps every invoice in sight, shows what a draft will issue, and holds back drafts that are out of date or too early", async () => {
    const chenBill = bill("t3", "Chen", 15, 300, 90, true);
    // Ben's draft was prepared at 240 and the month now works out to 252. Chen's issued invoice stays although Chen
    // is no longer billed this month (removed since). Aisha is not prepared yet.
    vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue({
      ...november,
      calculation: { ...november.calculation, bills: november.calculation.bills.slice(0, 2), readingIssues: [] },
      invoices: [
        { ...november.invoices[1]!, amount: 240, details: { tenant: { name: "Ben", roomName: "Room B" }, bill: bill("t2", "Ben", 30, 800, 240) } },
        { id: "i3", tenantId: "t3", periodKey: "2026-11", periodFrom: "2026-11-01", periodTo: "2026-11-15", status: "issued", number: "SR-00010", currency: "SGD", amount: 90,
          details: { tenant: { name: "Chen", roomName: "Room B" }, bill: chenBill } },
      ],
    });
    const view = await render();
    await act(async () => { await Promise.resolve(); });
    const rows = () => Array.from(view.host.querySelectorAll("tbody tr")).map(row => Array.from(row.querySelectorAll("td")).slice(0, 5).map(cell => cell.textContent));
    expect(rows()).toEqual([
      ["Aisha", "30", "820", "SGD 246.00", "Not prepared"],
      ["Ben", "30", "800", "SGD 240.00", "DraftOut of date"],
      ["ChenFinal billNo longer in this month's bills", "15", "300", "SGD 90.00", "SR-00010"],
    ]);
    expect(view.host.textContent).toContain("the drafts are out of date. Prepare the drafts again before issuing.");
    expect(view.button("Issue 1 draft")!.disabled).toBe(true);
    expect(view.button("Download the invoice for Chen")).toBeDefined();
    expect(view.button("Void the invoice for Chen")).toBeDefined();
    await view.unmount();

    // December is still running on the 8th: a final bill that ended on the 5th can go out, the others wait.
    const december = (tenantId: string, name: string, to: string, id: string): EnergyBillingInvoiceDto => ({
      id, tenantId, periodKey: "2026-12", periodFrom: "2026-12-01", periodTo: to, status: "draft", currency: "SGD", amount: 10,
      details: { tenant: { name, roomName: "Room A" }, bill: { ...bill(tenantId, name, 5, 30, 10, to !== "2026-12-31"), from: "2026-12-01", to } },
    });
    const drafts = [december("t1", "Aisha", "2026-12-31", "d1"), december("t2", "Ben", "2026-12-05", "d2")];
    vi.mocked(configApi.getEnergyBillingMonth).mockResolvedValue({
      ...november, month: { key: "2026-12", from: "2026-12-01", to: "2026-12-31" }, openDays: 24,
      calculation: { ...november.calculation, bills: drafts.map(draft => draft.details.bill!), readingIssues: [] }, invoices: drafts,
    });
    const running = await render();
    await act(async () => { await Promise.resolve(); });
    expect(Array.from(running.host.querySelectorAll("tbody tr")).map(row => row.querySelectorAll("td")[4]!.textContent)).toEqual(["DraftCan be issued from Fri 1 Jan 2027", "Draft"]);
    expect(running.host.textContent).toContain("A draft can be issued once the last day it covers is over.");
    expect(running.button("Issue 1 draft")!.disabled).toBe(false);
    expect(running.button("Issue 2 drafts")).toBeUndefined();
    await running.unmount();
  });

  it("shows what has been paid on each invoice and the month's totals, and records and removes payments", async () => {
    vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue(paidNovember);
    const view = await render();
    await act(async () => { await Promise.resolve(); });
    const cells = (row: number) => Array.from(view.host.querySelectorAll("tbody tr")[row]!.querySelectorAll("td")).slice(4, 6).map(cell => cell.textContent);
    expect(cells(0)).toEqual(["SR-00011Emailed Tue 1 Dec 2026", "Part paid · SGD 146.00 leftOverdue"]);
    expect(cells(1)).toEqual(["SR-00012", "Unpaid"]);
    expect(view.host.textContent).toContain("Issued SGD 498.00 · Paid SGD 100.00 · Still owed SGD 398.00SGD 146.00 overdue");

    await view.click("Record a payment from Aisha");
    const panel = view.host.querySelector("section[aria-label='Payments for SR-00011 (Aisha)']")!;
    expect(panel.textContent).toContain("SGD 146.00 still owed of SGD 246.00.");
    expect(panel.textContent).toContain("SGD 100.00 on Thu 3 Dec 2026Bank transfer 8812");
    expect(view.field("Amount received").value).toBe("146.00");
    const record = vi.spyOn(configApi, "recordEnergyBillingPayment").mockResolvedValue({
      invoices: [{ ...issuedAisha, payment: { status: "paid", paid: 246, outstanding: 0, overdue: false, payments: [payment, { ...payment, id: "p2", amount: 146 }] } }, issuedBen],
    });
    await view.type("Amount received", "200");
    await act(async () => (panel.querySelector("form") as HTMLFormElement).requestSubmit());
    expect(panel.textContent).toContain("That is more than the SGD 146.00 still owed.");
    expect(record).not.toHaveBeenCalled();
    await view.type("Amount received", "146");
    await view.type("Method or reference (optional)", " Cash ");
    await act(async () => (panel.querySelector("form") as HTMLFormElement).requestSubmit());
    expect(record).toHaveBeenCalledWith("hostel", "i1", { amount: 146, paidOn: "2026-12-08", method: "Cash", note: "" });
    expect(view.host.textContent).toContain("Payment recorded.");
    expect(cells(0)[1]).toBe("Paid");
    expect(view.host.textContent).toContain("Paid in full.");

    const remove = vi.spyOn(configApi, "deleteEnergyBillingPayment").mockResolvedValue({ invoices: paidNovember.invoices });
    await view.click("Remove the payment of SGD 146.00 on Thu 3 Dec 2026");
    expect(view.host.querySelector("dialog")?.textContent).toContain("Use this only for a payment recorded by mistake.");
    await act(async () => (Array.from(view.host.querySelectorAll("dialog button")).find(item => item.textContent === "Remove") as HTMLButtonElement).click());
    expect(remove).toHaveBeenCalledWith("hostel", "i1", "p2");
    expect(view.host.textContent).toContain("Payment removed.");
    await view.unmount();
  });

  it("says why an invoice with payments cannot be voided", async () => {
    vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue(paidNovember);
    vi.spyOn(configApi, "voidEnergyBillingInvoice").mockRejectedValue(new ConfigApiError("CONFLICT", "ENERGYIQ_BILLING_INVOICE_HAS_PAYMENTS_CONFLICT", 409));
    const view = await render();
    await act(async () => { await Promise.resolve(); });
    await view.click("Void the invoice for Aisha");
    await act(async () => (Array.from(view.host.querySelectorAll("dialog button")).find(item => item.textContent === "Void") as HTMLButtonElement).click());
    expect(view.host.querySelector("[role=alert]")?.textContent).toContain("This invoice has payments recorded. Remove them before voiding it.");
    await view.unmount();
  });

  it("emails one invoice or every issued one, and says who has no email address", async () => {
    vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue(paidNovember);
    const send = vi.spyOn(configApi, "emailEnergyBillingInvoices")
      .mockResolvedValueOnce({ invoices: paidNovember.invoices, email: { mode: "smtp", sent: [{ invoiceId: "i1", number: "SR-00011", tenantName: "Aisha", to: "aisha@example.com" }], noEmail: [], failed: [], alreadySent: 0 } })
      .mockResolvedValueOnce({ invoices: paidNovember.invoices, email: { mode: "test", sent: [{ invoiceId: "i1", number: "SR-00011", tenantName: "Aisha", to: "aisha@example.com" }], noEmail: [{ invoiceId: "i2", number: "SR-00012", tenantName: "Ben" }], failed: [], alreadySent: 0 } });
    const view = await render();
    await act(async () => { await Promise.resolve(); });
    // Ben has no address, so there is nothing to email him.
    expect(view.button("Email the invoice to Ben")).toBeUndefined();
    await view.click("Email the invoice to Aisha");
    const dialog = () => view.host.querySelector("dialog")!;
    expect(dialog().textContent).toContain("Email invoice SR-00011 to aisha@example.com?");
    expect(dialog().textContent).toContain("It was emailed on Tue 1 Dec 2026; this sends it again.");
    await act(async () => (Array.from(dialog().querySelectorAll("button")).find(item => item.textContent === "Email") as HTMLButtonElement).click());
    expect(send).toHaveBeenLastCalledWith("hostel", { invoiceId: "i1" });
    expect(view.host.textContent).toContain("Emailed 1 invoice.");

    await view.click("Email issued invoices");
    expect(dialog().textContent).toContain("Email 2 issued invoices to tenants?");
    expect(dialog().textContent).toContain("1 were emailed before and will be sent again. No email address, so skipped: Ben.");
    await act(async () => (Array.from(dialog().querySelectorAll("button")).find(item => item.textContent === "Email issued invoices") as HTMLButtonElement).click());
    expect(send).toHaveBeenLastCalledWith("hostel", { month: "2026-11" });
    expect(view.host.textContent).toContain("Saved 1 invoice email on the server (test mode: nothing was sent). Not emailed, no email address: Ben.");
    await view.unmount();
  });

  it("says when email is not set up on the server, and offers no email buttons", async () => {
    vi.spyOn(configApi, "getEnergyBillingMonth").mockResolvedValue(paidNovember);
    const view = await render({ ...overview, emailMode: "off" });
    await act(async () => { await Promise.resolve(); });
    expect(view.host.textContent).toContain("Email is not set up on this server yet, so invoices cannot be emailed.");
    expect(view.button("Email the invoice to Aisha")).toBeUndefined();
    expect(view.button("Email issued invoices")).toBeUndefined();
    await view.click("Settings");
    expect(view.host.textContent).toContain("Email invoices to tenants when they are issued");
    expect(view.host.textContent).toContain("Email is not set up on this server yet");
    await view.unmount();
  });

  it("saves emailing invoices on issue, and says public holidays are off-peak when the site's rate does", async () => {
    const save = vi.spyOn(configApi, "saveEnergyBillingSettings").mockResolvedValue(overview);
    const view = await render({ ...overview, sitePeakWindows: [{ days: ["monday", "friday"], from: "08:00", to: "22:00" }], siteHolidaysOffPeak: true });
    await view.click("Settings");
    expect(view.host.textContent).toContain("Peak hours come from this site's rate: mon, fri 08:00–22:00, and public holidays are off-peak all day.");
    const box = Array.from(view.host.querySelectorAll("label")).find(item => item.textContent?.startsWith("Email invoices to tenants"))!.querySelector("input")!;
    await act(async () => box.click());
    await view.submit();
    expect(save).toHaveBeenCalledWith("hostel", expect.objectContaining({ emailOnIssue: true }));
    await view.unmount();
  });

  it("lists what tenants still owe across all months", async () => {
    const owing: EnergyBillingOverviewDto = {
      ...overview,
      outstanding: {
        totals: [{ currency: "SGD", outstanding: 342, overdue: 90, invoices: 2 }],
        tenants: [
          { tenantId: "t2", name: "Ben", roomName: "Room B", currency: "SGD", outstanding: 252, overdue: 0, invoices: 1, oldestDueDate: "2026-12-15" },
          { tenantId: "t3", name: "Chen", roomName: "Room B", currency: "SGD", outstanding: 90, overdue: 90, invoices: 1, oldestDueDate: "2026-11-14" },
        ],
      },
    };
    const refresh = vi.spyOn(configApi, "getEnergyBilling").mockResolvedValue(owing);
    const view = await render();
    await view.click("Outstanding");
    expect(refresh).toHaveBeenCalledWith("hostel");
    expect(view.onChange).toHaveBeenCalledWith(owing);
    const shown = await render(owing);
    await shown.click("Outstanding");
    expect(shown.host.textContent).toContain("SGD 342.00 still owed on 2 invoicesSGD 90.00 overdue");
    const rows = Array.from(shown.host.querySelectorAll("tbody tr")).map(row => Array.from(row.querySelectorAll("td")).map(cell => cell.textContent));
    expect(rows).toEqual([
      ["BenRoom B", "1", "SGD 252.00", "–", "Tue 15 Dec 2026"],
      ["ChenRoom B", "1", "SGD 90.00", "SGD 90.00", "Sat 14 Nov 2026"],
    ]);
    await view.unmount();
    await shown.unmount();
  });

  it("says nothing is owed when every issued invoice is paid", async () => {
    vi.spyOn(configApi, "getEnergyBilling").mockResolvedValue(overview);
    const view = await render();
    await view.click("Outstanding");
    expect(view.host.textContent).toContain("Nothing is owed. Every issued invoice is paid.");
    await view.unmount();
  });

  it("adds a room only with a name and a meter", async () => {
    const save = vi.spyOn(configApi, "saveEnergyBillingItem").mockResolvedValue(overview);
    const view = await render();
    await view.click("Rooms");
    expect(view.host.textContent).toContain("Shared by Room A, Room B");
    await view.click("Add a room");
    await view.submit();
    expect(view.host.textContent).toContain("Name the room.");
    expect(view.host.textContent).toContain("Choose at least one meter.");
    expect(save).not.toHaveBeenCalled();
    await view.type("Room name", "Room C");
    // A meter another room or shared area already bills cannot be ticked again: its use would be billed twice.
    const choice = (text: string) => Array.from(view.host.querySelectorAll("form label")).find(item => item.textContent === text)!.querySelector("input")!;
    expect(choice("Room A meter (used by Room A)").disabled).toBe(true);
    expect(choice("Kitchen meter (used by Kitchen)").disabled).toBe(true);
    await act(async () => choice("Spare meter").click());
    await view.submit();
    expect(save).toHaveBeenCalledWith("hostel", "rooms", { name: "Room C", beds: 1, meterIds: ["m-s"] }, undefined);
    // Editing a room, its own meter stays ticked and changeable.
    await view.click("Edit Room A");
    expect(choice("Room A meter").checked).toBe(true);
    expect(choice("Room A meter").disabled).toBe(false);
    expect(choice("Room B meter (used by Room B)").disabled).toBe(true);
    await view.unmount();
  });

  it("lists tenants with their room, dates and allowance", async () => {
    const view = await render();
    await view.click("Tenants");
    const text = view.host.textContent ?? "";
    expect(text).toContain("Room A · 1 bed");
    expect(text).toContain("200 kWh free a month");
    expect(text).toContain("Moved out");
    await view.unmount();
  });
});

describe("billing forms", () => {
  it("checks settings and sends them tidied", () => {
    const draft = { ...settingsDraft(overview), currency: "myr", price: "0.33", peakPrice: "", paymentTermsDays: "abc" };
    expect(settingsProblems(draft)).toEqual([]);
    expect(settingsInput(draft)).toMatchObject({ currency: "MYR", pricePerKwh: 0.33, peakPricePerKwh: null, paymentTermsDays: 14, monthlyDrafts: true, autoIssue: false });
    expect(settingsProblems({ ...draft, issuerName: " ", price: "-1", currency: "M" })).toEqual(["issuer", "price", "currency"]);
  });

  it("checks a tenant against their room", () => {
    const draft = tenantDraft(null, overview.rooms, "2026-12-08");
    expect(draft).toMatchObject({ roomId: "ra", beds: "1", moveIn: "2026-12-08" });
    expect(tenantProblems({ ...draft, name: "Dan" }, overview.rooms)).toEqual([]);
    expect(tenantProblems({ ...draft, name: "Dan", beds: "2" }, overview.rooms)).toEqual(["beds"]);
    expect(tenantProblems({ ...draft, name: "", moveOut: "2026-12-01", email: "nope" }, overview.rooms)).toEqual(["name", "moveOut", "email"]);
  });

  it("checks a payment against what is owed and today, and sends it tidied", () => {
    const draft = paymentDraft(146, "2026-12-08");
    expect(draft).toEqual({ amount: "146.00", paidOn: "2026-12-08", method: "", note: "" });
    expect(paymentProblems(draft, 146, "2026-12-08")).toEqual([]);
    expect(paymentProblems({ ...draft, amount: "146.01" }, 146, "2026-12-08")).toEqual(["tooMuch"]);
    expect(paymentProblems({ ...draft, amount: "1.234", paidOn: "2026-12-09" }, 146, "2026-12-08")).toEqual(["amount", "date"]);
    expect(paymentProblems({ ...draft, amount: "0" }, 146, "2026-12-08")).toEqual(["amount"]);
    expect(paymentInput({ amount: " 20.5 ", paidOn: "2026-12-01", method: " Cash ", note: "" })).toEqual({ amount: 20.5, paidOn: "2026-12-01", method: "Cash", note: "" });
    expect(monthPaymentTotals(paidNovember.invoices)).toEqual({ issued: 498, paid: 100, outstanding: 398, overdue: 146 });
  });

  it("knows when a draft may be issued and when it no longer matches the month", () => {
    const draft = { tenantId: "t1", amount: 246, periodFrom: "2026-11-01", periodTo: "2026-11-30" };
    expect(draftPeriodOver(draft, "2026-11-30")).toBe(false);
    expect(draftPeriodOver(draft, "2026-12-01")).toBe(true);
    expect(draftIssueDay(draft)).toBe("2026-12-01");
    const live = { tenantId: "t1", amount: 246, from: "2026-11-01", to: "2026-11-30" };
    expect(draftOutOfDate(draft, [live])).toBe(false);
    expect(draftOutOfDate(draft, [{ ...live, amount: 246.004 }])).toBe(false);
    expect(draftOutOfDate(draft, [{ ...live, amount: 246.01 }])).toBe(true);
    expect(draftOutOfDate(draft, [{ ...live, to: "2026-11-20" }])).toBe(true);
    expect(draftOutOfDate(draft, [])).toBe(true);
    // Void invoices take no row; an invoice whose tenant is no longer billed keeps one.
    const rows = billingMonthRows(november.calculation.bills.slice(0, 1), [
      { ...november.invoices[0]!, id: "void", status: "void" }, november.invoices[0]!, november.invoices[1]!,
    ]);
    expect(rows.map(row => [row.tenantId, row.bill?.tenantName, row.invoice?.id])).toEqual([["t1", "Aisha", "i1"], ["t2", undefined, "i2"]]);
    expect([...metersInUse([...overview.rooms, ...overview.commonAreas], "ra")]).toEqual([["m-b", "Room B"], ["m-k", "Kitchen"]]);
  });

  it("offers the last year of months and any with invoices, last month first", () => {
    const choices = billingMonthChoices("2026-12-08", ["2025-06"]);
    expect(choices.preferred).toBe("2026-11");
    expect(choices.months.slice(0, 3)).toEqual(["2026-12", "2026-11", "2026-10"]);
    expect(choices.months.at(-1)).toBe("2025-06");
    expect(choices.months).toHaveLength(14);
  });
});
