import { describe, expect, it } from "vitest";

import {
  billingDates,
  calculateBilling,
  type BillingInput,
  type MeterDayUse,
  type MeterUse,
} from "./billing-calculation.js";

const NOVEMBER = billingDates("2026-11-01", "2026-11-30");

const dailyUse = (
  meters: Record<string, number | ((date: string) => MeterDayUse | number | undefined)>,
  dates = NOVEMBER,
): MeterUse => new Map(Object.entries(meters).map(([meterId, value]) => [meterId, new Map(dates.flatMap((date) => {
  const day = typeof value === "function" ? value(date) : value;
  if (day === undefined) return [];
  return [[date, typeof day === "number" ? { kwh: day, peakKwh: 0, estimated: false } : day]];
}))]));

const base = (overrides: Partial<BillingInput>): BillingInput => ({
  periodFrom: "2026-11-01",
  periodTo: "2026-11-30",
  rate: { kind: "flat", pricePerKwh: 0.33 },
  rooms: [],
  commonAreas: [],
  tenants: [],
  use: new Map(),
  ...overrides,
});

describe("calculateBilling", () => {
  it("bills one tenant for one room's meter (billing 1.0)", () => {
    const result = calculateBilling(base({
      rooms: [{ id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] }],
      tenants: [{ id: "t1", name: "Aisha", roomId: "r1", beds: 1, moveIn: "2026-10-01" }],
      use: dailyUse({ m1: 10 }),
    }));
    expect(result.bills).toEqual([expect.objectContaining({
      tenantId: "t1", from: "2026-11-01", to: "2026-11-30", days: 30, finalBill: false,
      roomKwh: { peak: 0, offPeak: 300 }, chargeableKwh: { peak: 0, offPeak: 300 }, amount: 99,
    })]);
    expect(result.unbilled).toEqual([]);
    expect(result.totalMeteredKwh).toBe(300);
    expect(result.totalBilledKwh).toBe(300);
  });

  it("splits a room by the beds each tenant rents (billing 2.0)", () => {
    const result = calculateBilling(base({
      rooms: [{ id: "r1", name: "Room 1", beds: 3, meterIds: ["m1"] }],
      tenants: [
        { id: "t1", name: "Ben", roomId: "r1", beds: 1, moveIn: "2026-11-01" },
        { id: "t2", name: "Chen", roomId: "r1", beds: 2, moveIn: "2026-11-01" },
      ],
      use: dailyUse({ m1: 9 }),
    }));
    expect(result.bills.map((bill) => [bill.tenantId, bill.roomKwh.offPeak, bill.amount])).toEqual([
      ["t1", 90, 29.7],
      ["t2", 180, 59.4],
    ]);
  });

  it("gives a tenant who moves out mid-month a final bill, and shares the rest of the month among those who stay", () => {
    const result = calculateBilling(base({
      rooms: [{ id: "r1", name: "Room 1", beds: 2, meterIds: ["m1"] }],
      tenants: [
        { id: "stay", name: "Dewi", roomId: "r1", beds: 1, moveIn: "2026-01-01" },
        { id: "leave", name: "Eng", roomId: "r1", beds: 1, moveIn: "2026-01-01", moveOut: "2026-11-15" },
      ],
      use: dailyUse({ m1: 10 }),
    }));
    const [stay, leave] = result.bills;
    expect(leave).toMatchObject({ from: "2026-11-01", to: "2026-11-15", days: 15, finalBill: true, roomKwh: { offPeak: 75 } });
    expect(stay).toMatchObject({ days: 30, finalBill: false, roomKwh: { offPeak: 75 + 150 } });
    expect(result.totalBilledKwh).toBe(300);
  });

  it("takes a monthly free allowance, pro-rated by the days lived there (billing 3.0)", () => {
    const result = calculateBilling(base({
      rooms: [
        { id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] },
        { id: "r2", name: "Room 2", beds: 1, meterIds: ["m2"] },
      ],
      tenants: [
        { id: "full", name: "Farah", roomId: "r1", beds: 1, moveIn: "2026-09-01", allowanceKwhPerMonth: 200 },
        { id: "half", name: "Gopal", roomId: "r2", beds: 1, moveIn: "2026-11-16", allowanceKwhPerMonth: 200 },
        { id: "low", name: "Hui", roomId: "r2", beds: 1, moveIn: "2026-11-01", moveOut: "2026-11-15", allowanceKwhPerMonth: 200 },
      ],
      use: dailyUse({ m1: 10, m2: 2 }),
    }));
    const byId = Object.fromEntries(result.bills.map((bill) => [bill.tenantId, bill]));
    expect(byId.full).toMatchObject({ allowanceKwh: 200, chargeableKwh: { offPeak: 100 }, amount: 33 });
    expect(byId.half).toMatchObject({ days: 15, allowanceKwh: 30, chargeableKwh: { offPeak: 0 }, amount: 0 });
    // The allowance never goes below zero use: 15 days of 2 kWh is 30 kWh, all of it free.
    expect(byId.low).toMatchObject({ allowanceKwh: 30, amount: 0 });
  });

  it("shares a common area between the rooms it serves, by occupied bed or by occupied room (billing 4.0)", () => {
    const rooms = [
      { id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] },
      { id: "r2", name: "Room 2", beds: 2, meterIds: ["m2"] },
    ];
    const tenants = [
      { id: "t1", name: "Ida", roomId: "r1", beds: 1, moveIn: "2026-11-01" },
      { id: "t2", name: "Jun", roomId: "r2", beds: 2, moveIn: "2026-11-01" },
    ];
    const use = dailyUse({ m1: 0, m2: 0, kitchen: 6 });
    const perBed = calculateBilling(base({
      rooms, tenants, use,
      commonAreas: [{ id: "k", name: "Kitchen", meterIds: ["kitchen"], roomIds: ["r1", "r2"], split: "per_bed" }],
    }));
    expect(perBed.bills.map((bill) => bill.commonAreas[0]!.kwh.offPeak)).toEqual([60, 120]);
    const perRoom = calculateBilling(base({
      rooms, tenants, use,
      commonAreas: [{ id: "k", name: "Kitchen", meterIds: ["kitchen"], roomIds: ["r1", "r2"], split: "per_room" }],
    }));
    expect(perRoom.bills.map((bill) => bill.commonAreas[0]!.kwh.offPeak)).toEqual([90, 90]);
    expect(perRoom.bills[0]!.amount).toBe(29.7);
  });

  it("reports use on days nobody lived there as unbilled", () => {
    const result = calculateBilling(base({
      rooms: [{ id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] }],
      commonAreas: [{ id: "k", name: "Kitchen", meterIds: ["kitchen"], roomIds: ["r1"], split: "per_bed" }],
      tenants: [{ id: "t1", name: "Kumar", roomId: "r1", beds: 1, moveIn: "2026-11-21" }],
      use: dailyUse({ m1: 1, kitchen: 2 }),
    }));
    expect(result.unbilled).toEqual([
      { kind: "room", id: "r1", name: "Room 1", kwh: 20 },
      { kind: "common_area", id: "k", name: "Kitchen", kwh: 40 },
    ]);
    expect(result.bills[0]).toMatchObject({ days: 10, roomKwh: { offPeak: 10 }, commonAreas: [{ kwh: { offPeak: 20 } }] });
    expect(result.totalMeteredKwh).toBe(90);
    expect(result.totalBilledKwh).toBe(30);
  });

  it("prices peak and off-peak use separately, taking the allowance from both in proportion", () => {
    const result = calculateBilling(base({
      rate: { kind: "time_of_day", peakPricePerKwh: 0.5, offPeakPricePerKwh: 0.25 },
      rooms: [{ id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] }],
      tenants: [{ id: "t1", name: "Lim", roomId: "r1", beds: 1, moveIn: "2026-11-01", allowanceKwhPerMonth: 150 }],
      use: dailyUse({ m1: () => ({ kwh: 10, peakKwh: 4, estimated: false }) }),
    }));
    expect(result.bills[0]).toMatchObject({
      roomKwh: { peak: 120, offPeak: 180 },
      allowanceKwh: 150,
      chargeableKwh: { peak: 60, offPeak: 90 },
      peakAmount: 30,
      offPeakAmount: 22.5,
      amount: 52.5,
    });
  });

  it("uses a tenant's own contract rate over the site's", () => {
    const result = calculateBilling(base({
      rooms: [{ id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] }],
      tenants: [{ id: "t1", name: "Mei", roomId: "r1", beds: 1, moveIn: "2026-11-01", rate: { kind: "flat", pricePerKwh: 0.3 } }],
      use: dailyUse({ m1: 10 }),
    }));
    expect(result.bills[0]!.amount).toBe(90);
  });

  it("lists meters with days that have no readings or estimated readings", () => {
    const result = calculateBilling(base({
      rooms: [{ id: "r1", name: "Room 1", beds: 1, meterIds: ["m1", "m2"] }],
      tenants: [{ id: "t1", name: "Nur", roomId: "r1", beds: 1, moveIn: "2026-11-01" }],
      use: dailyUse({
        m1: (date) => date === "2026-11-29" || date === "2026-11-30" ? undefined : 5,
        m2: (date) => ({ kwh: 1, peakKwh: 0, estimated: date === "2026-11-10" }),
      }),
    }));
    expect(result.readingIssues).toEqual([
      { meterId: "m1", missingDays: ["2026-11-29", "2026-11-30"], estimatedDays: [] },
      { meterId: "m2", missingDays: [], estimatedDays: ["2026-11-10"] },
    ]);
    expect(result.bills[0]!.roomKwh.offPeak).toBe(28 * 5 + 30);
  });

  it("handles a large site (2,000 rooms, 4,000 tenants, shared areas) quickly", () => {
    const rooms = Array.from({ length: 2_000 }, (_, index) => ({ id: `r${index}`, name: `Room ${index}`, beds: 2, meterIds: [`m${index}`] }));
    const tenants = rooms.flatMap((room) => [
      { id: `${room.id}-a`, name: "A", roomId: room.id, beds: 1, moveIn: "2026-01-01" },
      { id: `${room.id}-b`, name: "B", roomId: room.id, beds: 1, moveIn: "2026-01-01", moveOut: "2026-11-20" },
    ]);
    const commonAreas = Array.from({ length: 100 }, (_, index) => ({
      id: `k${index}`, name: `Kitchen ${index}`, meterIds: [`k${index}`], roomIds: rooms.slice(index * 20, index * 20 + 20).map((room) => room.id), split: "per_bed" as const,
    }));
    const use = dailyUse(Object.fromEntries([...rooms.map((room) => [room.meterIds[0]!, 2]), ...commonAreas.map((area) => [area.meterIds[0]!, 4])]));
    const started = performance.now();
    const result = calculateBilling(base({ rooms, commonAreas, tenants, use }));
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.bills).toHaveLength(4_000);
    expect(result.totalBilledKwh).toBeCloseTo(result.totalMeteredKwh, 3);
  });

  it("leaves out tenants who did not live there in the period, and refuses bad input", () => {
    const rooms = [{ id: "r1", name: "Room 1", beds: 1, meterIds: ["m1"] }];
    const result = calculateBilling(base({
      rooms,
      tenants: [
        { id: "gone", name: "Omar", roomId: "r1", beds: 1, moveIn: "2026-01-01", moveOut: "2026-10-31" },
        { id: "future", name: "Priya", roomId: "r1", beds: 1, moveIn: "2026-12-01" },
      ],
      use: dailyUse({ m1: 1 }),
    }));
    expect(result.bills).toEqual([]);
    expect(result.unbilled).toEqual([{ kind: "room", id: "r1", name: "Room 1", kwh: 30 }]);
    expect(() => calculateBilling(base({ rooms, tenants: [{ id: "x", name: "X", roomId: "nope", beds: 1, moveIn: "2026-11-01" }] })))
      .toThrow("ENERGYIQ_BILLING_ROOM_UNKNOWN:nope");
    expect(() => calculateBilling(base({ periodFrom: "2026-11-31" }))).toThrow("ENERGYIQ_BILLING_DATE_INVALID:2026-11-31");
    expect(() => calculateBilling(base({ periodFrom: "2026-12-01" }))).toThrow("ENERGYIQ_BILLING_PERIOD_INVALID");
    expect(() => calculateBilling(base({ rooms, tenants: [{ id: "x", name: "X", roomId: "r1", beds: 0, moveIn: "2026-11-01" }] })))
      .toThrow("ENERGYIQ_BILLING_BEDS_INVALID:x");
  });
});
