/** @vitest-environment happy-dom */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configApi, type EnergyBillingMonthDto, type EnergyBillingOverviewDto } from "../../../lib/config-api";
import { SiteBillingView } from "./site-billing";
import { billingMonthChoices, settingsDraft, settingsInput, settingsProblems, tenantDraft, tenantProblems } from "./site-billing-model";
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
  meters: [{ id: "m-a", name: "Room A meter", locationId: "l1" }, { id: "m-b", name: "Room B meter", locationId: "l1" }, { id: "m-k", name: "Kitchen meter", locationId: "l1" }],
});
const overview: EnergyBillingOverviewDto = {
  projectId: "hostel",
  today: "2026-12-08",
  settings: {
    projectId: "hostel", monthlyDrafts: true, autoIssue: false, currency: "SGD", pricePerKwh: 0.3, issuerName: "Sunrise Hostel Pte Ltd",
    issuerDetails: "1 Example Road", invoicePrefix: "SR-", nextInvoiceNumber: 12, paymentTermsDays: 14,
  },
  defaults: { currency: "SGD", pricePerKwh: 0.29 },
  sitePeakWindows: [],
  rooms: [{ id: "ra", name: "Room A", beds: 1, meterIds: ["m-a"] }, { id: "rb", name: "Room B", beds: 2, meterIds: ["m-b"] }],
  commonAreas: [{ id: "k", name: "Kitchen", meterIds: ["m-k"], roomIds: ["ra", "rb"], split: "per_bed" }],
  tenants: [
    { id: "t1", name: "Aisha", roomId: "ra", beds: 1, moveIn: "2026-08-01", email: "aisha@example.com", allowanceKwhPerMonth: 200 },
    { id: "t2", name: "Ben", roomId: "rb", beds: 1, moveIn: "2026-08-01" },
    { id: "t3", name: "Chen", roomId: "rb", beds: 1, moveIn: "2026-08-01", moveOut: "2026-11-15" },
  ],
  months: [{ key: "2026-10", drafts: 0, issued: 3, voided: 0, issuedAmount: 640 }],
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
    const rows = Array.from(view.host.querySelectorAll("tbody tr")).map(row => Array.from(row.querySelectorAll("td")).slice(0, 5).map(cell => cell.textContent));
    expect(rows).toEqual([
      ["Aisha", "30", "820", "SGD 246.00", "SR-00011"],
      ["Ben", "30", "840", "SGD 252.00", "Draft"],
      ["ChenFinal bill", "15", "300", "SGD 90.00", "Not prepared"],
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
    const meter = Array.from(view.host.querySelectorAll("form label")).find(item => item.textContent === "Room A meter")!.querySelector("input")!;
    await act(async () => meter.click());
    await view.submit();
    expect(save).toHaveBeenCalledWith("hostel", "rooms", { name: "Room C", beds: 1, meterIds: ["m-a"] }, undefined);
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

  it("offers the last year of months and any with invoices, last month first", () => {
    const choices = billingMonthChoices("2026-12-08", ["2025-06"]);
    expect(choices.preferred).toBe("2026-11");
    expect(choices.months.slice(0, 3)).toEqual(["2026-12", "2026-11", "2026-10"]);
    expect(choices.months.at(-1)).toBe("2025-06");
    expect(choices.months).toHaveLength(14);
  });
});
