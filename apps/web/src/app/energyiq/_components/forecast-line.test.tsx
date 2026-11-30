/** @vitest-environment happy-dom */
/**
 * The forecast on Overview is one plain sentence, a fact rather than a second thing to click: the page's only action is
 * "See the full analysis", and the forecast in detail is part of Analysis.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ executeEnergyScopeAnalysis: vi.fn(), getEnergyOperationalPolicies: vi.fn() }));
vi.mock("../../../lib/config-api", () => ({ configApi: api }));
vi.mock("./device-statistics", () => ({ deviceStatistics: () => ({ daily: [] }), periodDates: () => [] }));
vi.mock("./forecast-model", () => ({
  localDate: () => "2026-11-30",
  forecastNextMonth: () => ({ month: { from: "2026-12-01", toExclusive: "2027-01-01" }, kwh: { low: 1300, mid: 1476.4, high: 1650 }, cost: { low: 380, mid: 422.2, high: 470, currency: "SGD" } }),
}));

import { ForecastLine } from "./forecast-line";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("React", React);
  api.executeEnergyScopeAnalysis.mockResolvedValue({ explorerTrends: [{ id: "__scope__", cells: [], expectedMinutesPerHour: 60 }], context: { timezone: "Asia/Singapore", from: "2026-11-02T16:00:00Z", to: "2026-11-29T16:00:00Z" } });
  api.getEnergyOperationalPolicies.mockResolvedValue({ operatingCalendarRevisions: [], tariffRevisions: [], published: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says what next month should use and cost in one sentence, with no link of its own", async () => {
  await act(async () => root.render(<ForecastLine projectId="p1" />));
  await act(async () => { await Promise.resolve(); });
  expect(container.textContent).toBe("Expected in December: about 1,476 kWh, around S$422.");
  expect(container.querySelector("a")).toBeNull();
});
