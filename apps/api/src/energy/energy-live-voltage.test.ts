import type { EnergyIqLiveVoltageSample } from "@datafoundry/metadata";
import { describe, expect, it } from "vitest";

import { lowestSuppliedPhase, lowVoltageSpell, voltageBackAt } from "./energy-live-voltage.js";

const T0 = Date.parse("2026-12-10T13:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const check = (minutes: number, lowestVolts: number | null, extra: Partial<EnergyIqLiveVoltageSample> = {}): EnergyIqLiveVoltageSample =>
  ({ meterPointId: "lift", polledAt: at(minutes), lowestVolts, online: true, ...extra });
const settings = { lowVolts: 207, minutes: 10 };

describe("Live voltage", () => {
  it("takes a three-phase meter's lowest phase with supply, and a phase near 0 V as not wired", () => {
    expect(lowestSuppliedPhase([231])).toEqual({ volts: 231 });
    expect(lowestSuppliedPhase([231, 204.5, 229])).toEqual({ volts: 204.5, phase: 1 });
    expect(lowestSuppliedPhase([0, null, 229])).toEqual({ volts: 229, phase: 2 });
    expect(lowestSuppliedPhase([0, null, 3])).toBeNull();
    expect(lowestSuppliedPhase([])).toBeNull();
  });

  it("calls a voltage low only once it stays low over two checks in a row for the site's time", () => {
    const now = T0 + 15 * 60_000;
    // One low check is never enough, however long ago the meter sent it.
    expect(lowVoltageSpell([check(0, 230), check(15, 198, { reportedAt: at(-120) })], settings, now)).toBeUndefined();
    // Two in a row, 15 minutes apart: low since the first.
    expect(lowVoltageSpell([check(-15, 230), check(0, 204, { reportedAt: at(-5) }), check(15, 198, { lowestPhase: 1 })], settings, now)).toEqual({
      since: at(-5), lowestVolts: 198, lowestPhase: 1, checks: 2,
    });
    // The time the meter sent its first low value is never before the check before it.
    expect(lowVoltageSpell([check(-15, 230), check(0, 204, { reportedAt: at(-90) }), check(15, 205)], settings, now)?.since).toBe(at(-15));
    // A longer time takes more checks.
    expect(lowVoltageSpell([check(0, 204), check(15, 205)], { lowVolts: 207, minutes: 30 }, now)).toBeUndefined();
    expect(lowVoltageSpell([check(0, 204), check(15, 205), check(30, 205)], { lowVolts: 207, minutes: 30 }, now + 15 * 60_000)).toMatchObject({ since: at(0), checks: 3 });
  });

  it("never judges a meter offline, without a voltage, or with a gap in its checks", () => {
    const now = T0 + 30 * 60_000;
    expect(lowVoltageSpell([check(0, 200), check(15, 200), check(30, null, { online: false })], settings, now)).toBeUndefined();
    expect(lowVoltageSpell([check(0, 200), check(15, 200, { online: false }), check(30, 200)], settings, now)).toBeUndefined();
    expect(lowVoltageSpell([check(0, 200), check(15, null), check(30, 200)], settings, now)).toBeUndefined();
    // The live check stopped for an hour in between: not one spell.
    expect(lowVoltageSpell([check(-45, 200), check(30, 200)], settings, now)).toBeUndefined();
    // Nothing read for the last 45 minutes: nothing to say about now.
    expect(lowVoltageSpell([check(0, 200), check(15, 200)], settings, T0 + 70 * 60_000)).toBeUndefined();
  });

  it("is back to normal only at or above the site's normal level, from the first check that found it so", () => {
    const now = T0 + 45 * 60_000;
    expect(voltageBackAt([check(0, 200), check(15, 212), check(30, 214)], 216, now)).toBeUndefined();
    expect(voltageBackAt([check(0, 200), check(15, 217, { reportedAt: at(10) }), check(30, 225)], 216, now)).toBe(at(10));
    expect(voltageBackAt([check(0, 200), check(15, 230, { online: false })], 216, now)).toBeUndefined();
    expect(voltageBackAt([check(0, 200), check(15, null)], 216, now)).toBeUndefined();
  });
});
