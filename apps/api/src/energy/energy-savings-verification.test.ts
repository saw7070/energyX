import { createMetadataStore } from "@datafoundry/metadata";
import type { AnalysisData, TrendCell, TrendSeries } from "@datafoundry/site-report";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConfigApiContext } from "../routes/types.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import { handleEnergyApiRequest } from "./energy-api.js";
import { clearVerifiedSavingsCache, tariffPrice } from "./energy-savings-verification.js";

/**
 * Proof of savings through the API: the readings the loader asks for, the saved baseline, overlaps between changes,
 * who may see the results, and the price through a published tariff. The analysis itself is stood in for with made-up
 * sample readings (the method is tested in verified-savings.test.ts); everything after it is the real code.
 */
const PROJECT = "ngee-ann-polytechnic";
const sample = vi.hoisted(() => ({ data: null as unknown, calls: [] as Array<{ from: string; to: string; trendMeterIds?: readonly string[] }> }));

vi.mock("./project-analysis-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./project-analysis-resolver.js")>();
  return {
    ...actual,
    resolvePublishedEnergyQueryContext: vi.fn((input: { request: { projectId: string; from: string; to: string } }) => ({
      context: { projectId: input.request.projectId, scopeId: "root", from: input.request.from, to: input.request.to, timezone: "Asia/Singapore", dataSnapshotId: "snapshot-1", tariffScheduleVersion: "", businessCalendarVersion: "" },
      projectRelease: null,
    })),
  };
});
vi.mock("./energy-analysis.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./energy-analysis.js")>();
  return {
    ...actual,
    executeEnergyScopeAnalysisWithLatestAvailable: vi.fn(async (input: { context: { from: string; to: string }; trendMeterIds?: readonly string[] }) => {
      sample.calls.push({ from: input.context.from, to: input.context.to, ...(input.trendMeterIds ? { trendMeterIds: input.trendMeterIds } : {}) });
      return {};
    }),
  };
});
vi.mock("@datafoundry/site-report", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@datafoundry/site-report")>();
  return { ...actual, assembleAnalysisData: vi.fn(() => sample.data) };
});

const DAY_MS = 86_400_000;
const datesBetween = (from: string, to: string) => {
  const dates: string[] = [];
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += DAY_MS) dates.push(new Date(time).toISOString().slice(0, 10));
  return dates;
};
/** Corridor lights at 4 kWh an hour at night, alternately a little more and a little less each day; 30% less from 18 Nov. */
const corridor = (date: string, hour: number) => (hour < 7 || hour >= 19 ? 4 : 0.5) * (Number(date.slice(8)) % 2 ? 1.04 : 0.96) * (date > "2026-11-17" ? 0.7 : 1);
const series = (id: string, dates: string[], kwh: (date: string, hour: number) => number): TrendSeries =>
  ({ id, expectedMinutesPerHour: 60, cells: dates.flatMap(date => Array.from({ length: 24 }, (_, hour): TrendCell => [date, hour, kwh(date, hour), 60, 0, 0])) });
function sampleData(): AnalysisData {
  const dates = datesBetween("2026-10-01", "2026-12-08");
  const lights = series("corridor", dates, corridor);
  const pump = series("pump", dates, () => 1);
  return {
    projectId: PROJECT, projectName: "Sample Court", timezone: "Asia/Singapore", snapshotId: "snapshot-1",
    current: { project: { id: "project", name: "Sample Court", dates, timezone: "Asia/Singapore", total: series("__scope__", dates, (date, hour) => corridor(date, hour) + 1), types: {},
      meters: [{ id: "corridor", name: "Corridor lights", location: "", category: "light", official: true, series: lights }, { id: "pump", name: "Water pump", location: "", category: "load", official: true, series: pump }],
      usageKwh: null, peakKw: null, peakAt: null, cost: null, typeTotals: {}, coverage: 100 }, spaces: [] },
    previous: null, history: null, circuits: [], holidays: new Map(), openingHours: null, actions: [],
  };
}

// The API's answers as the tests read them: loosely typed, checked by the assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

const request = (method: string, url: string, body?: unknown): IncomingMessage => {
  const stream = new PassThrough() as PassThrough & IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = body === undefined ? {} : { "content-type": "application/json" };
  stream.end(body === undefined ? undefined : JSON.stringify(body));
  return stream;
};

describe("verified savings through the API", () => {
  let root: string;
  let metadata: ReturnType<typeof createMetadataStore>;
  const call = async (userId: string, method: string, segments: string[], body?: unknown) => {
    const context = { metadataStore: metadata, userId, workspaceId: "default", dataGateway: {} } as unknown as Required<ConfigApiContext>;
    const response = await handleEnergyApiRequest(request(method, `/api/v1/energy/${segments.join("/")}`, body), segments, context);
    return { status: response.status, data: (response.body as { data?: Body }).data };
  };
  const path = (...rest: string[]) => ["projects", PROJECT, "savings-checks", ...rest];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T02:00:00Z"));
    root = mkdtempSync(join(tmpdir(), "verified-savings-"));
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
    ensureEnergyIqBootstrap(metadata);
    metadata.db.prepare("UPDATE energyiq_projects SET status = 'published' WHERE id = ?").run(PROJECT);
    metadata.energyIq.roles.create({ id: "role-facility", name: "Facility editor", permissions: { reports: "read", facility: "write" } });
    metadata.energyIq.roles.create({ id: "role-facility-only", name: "Facility viewer", permissions: { facility: "read" } });
    for (const [id, role] of [["viewer", null], ["facility", "role-facility"], ["facility-only", "role-facility-only"]] as const) {
      metadata.users.createPasswordUser({ id, email: `${id}@example.test` });
      metadata.workspaceMemberships.upsert({ workspace_id: "default", user_id: id, role: "member" });
      metadata.db.prepare("UPDATE workspace_memberships SET role_id = ? WHERE workspace_id = 'default' AND user_id = ?").run(role, id);
    }
    sample.data = sampleData();
    sample.calls.length = 0;
    clearVerifiedSavingsCache();
  });
  afterEach(() => { vi.useRealTimers(); metadata.close(); rmSync(root, { recursive: true, force: true }); });

  it("measures each change against its own baseline, keeps that baseline, and warns where savings overlap", async () => {
    const lights = (await call("facility", "POST", path(), { name: "Corridor lights: earlier night step-down", changeDate: "2026-11-17", meterIds: ["corridor"], expectedKwhPerMonth: 1500 })).data!.checks[0];
    expect(lights).toMatchObject({ expectedKwhPerMonth: 1500 });
    await call("facility", "POST", path(), { name: "Whole site: timers checked", changeDate: "2026-11-24", meterIds: [] });
    expect((await call("facility", "POST", path(), { name: "x", changeDate: "2026-11-24", expectedKwhPerMonth: -1 })).status).toBe(400);

    const list = await call("viewer", "GET", path("results"));
    expect(list.status).toBe(200);
    expect(list.data).toMatchObject({ projectId: PROJECT, lastDate: "2026-12-08", canEdit: false });
    // The readings asked for: from 4 weeks before the oldest change to yesterday, with the corridor lights on their own.
    expect(sample.calls).toHaveLength(1);
    expect(sample.calls[0]).toMatchObject({ from: "2026-10-20", to: "2026-12-08" });
    expect(sample.calls[0]!.trendMeterIds).toContain("corridor");

    const savings = list.data!.savings as Body[];
    const byTitle = new Map(savings.map(item => [item.title, item]));
    const corridorSaving = byTitle.get("Corridor lights: earlier night step-down")!;
    expect(corridorSaving).toMatchObject({ status: "saving", scope: "meters", meterIds: ["corridor"], expectedKwhPerMonth: 1500, overlaps: [{ title: "Whole site: timers checked" }] });
    expect(corridorSaving.figures.savedPct).toBeCloseTo(30, 0);
    expect(corridorSaving).not.toHaveProperty("days");
    expect(byTitle.get("Whole site: timers checked")).toMatchObject({ scope: "site", overlaps: [{ title: "Corridor lights: earlier night step-down" }] });
    // No tariff for these dates: the saving is in kWh only, never a made-up price.
    expect(corridorSaving.figures.money).toBeNull();

    // The baseline is kept with the change, so the saving survives the readings before it being removed.
    const kept = metadata.energyIq.targets.getSavingsCheck(lights.id)!.baseline!;
    expect(kept).toMatchObject({ key: "v1|2026-11-17|corridor", savedAt: "2026-12-09T02:00:00.000Z" });
    expect(kept.model).toMatchObject({ days: 28 });

    // The detail has the day-by-day figures; asking again uses the result just worked out.
    const detail = await call("facility", "GET", path(lights.id, "result"));
    expect(detail.data).toMatchObject({ canEdit: true, saving: { changeId: lights.id, status: "saving" } });
    expect(detail.data!.saving.days).toHaveLength(21);
    expect(detail.data!.saving.days[0]).toMatchObject({ date: "2026-11-18", counted: true });
    expect(sample.calls).toHaveLength(1);
    expect((await call("viewer", "GET", path("missing", "result"))).status).toBe(404);

    // Months later the readings before the change are gone: the kept baseline stands in for them.
    vi.setSystemTime(new Date("2026-12-10T02:00:00Z"));
    const later = sampleData();
    const trimmed = (s: TrendSeries): TrendSeries => ({ ...s, cells: s.cells.filter(cell => cell[0] >= "2026-11-10") });
    sample.data = { ...later, current: { ...later.current, project: { ...later.current.project, total: trimmed(later.current.project.total!), meters: later.current.project.meters.map(m => ({ ...m, series: trimmed(m.series!) })) } } };
    const again = (await call("viewer", "GET", path(lights.id, "result"))).data!.saving;
    expect(again).toMatchObject({ status: "saving", baseline: { source: "saved", days: 28, savedAt: "2026-12-09T02:00:00.000Z" } });
  });

  it("shows results only to people who may read the site's reports", async () => {
    await call("facility", "POST", path(), { name: "LED fittings", changeDate: "2026-11-17", meterIds: ["corridor"] });
    expect((await call("facility-only", "GET", path("results"))).status).toBe(403);
    expect(sample.calls).toHaveLength(0);
  });

  it("asks for no readings when no change is recorded", async () => {
    const list = await call("viewer", "GET", path("results"));
    expect(list.data).toMatchObject({ savings: [], lastDate: null });
    expect(sample.calls).toHaveLength(0);
  });
});

describe("the price of a verified saving", () => {
  it("prices expected and measured use hour by hour through the site's tariff, adding GST to a rate before tax", () => {
    const root = mkdtempSync(join(tmpdir(), "verified-savings-price-"));
    const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
    try {
      metadata.workspaces.upsert({ id: "workspace-1", owner_user_id: "dev-user", name: "Sample client", kind: "customer" });
      metadata.energyIq.upsertProject({ id: "project-1", workspace_id: "workspace-1", name: "Sample Court", status: "published", timezone: "Asia/Singapore", root_scope_id: "project-1-root" });
      metadata.energyIq.upsertProjectNode({ id: "project-1-root", project_id: "project-1", name: "Sample Court", node_type: "project" });
      metadata.energyIq.operationalPolicy.publishTariffSchedule({
        version_id: "tariff-v1", project_id: "project-1", published_by: "dev-user", activate: true,
        entries: [{ id: "rate", owner: { kind: "project" }, effective_from: "2026-01-01T00:00:00+08:00", currency: "SGD", rate_per_kwh: 0.3, rate_basis: "tax_exclusive", tax: { name: "GST", rate_pct: 9 } }],
      });
      metadata.energyIq.operationalPolicy.publishOperatingCalendar({
        version_id: "calendar-v1", project_id: "project-1", published_by: "dev-user", activate: true,
        entries: [{ id: "hours", owner: { kind: "project" }, effective_from: "2026-01-01", weekly: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map(day => [day, [{ from: "09:00", to: "18:00" }]])) as never, exceptions: [] }],
      });
      const price = tariffPrice(metadata, { projectId: "project-1", scopeId: "project-1-root", tariffScheduleVersion: "tariff-v1", businessCalendarVersion: "calendar-v1" }, "Asia/Singapore");
      const result = price([
        { date: "2026-11-18", expected: Array(24).fill(1), measured: Array(24).fill(0.5) },
        { date: "2026-11-19", expected: Array(24).fill(1), measured: Array(24).fill(0.75) },
      ]);
      expect(result).toMatchObject({ currency: "SGD", taxIncluded: true, taxName: "GST", timeOfUse: false });
      expect(result!.expectedCost).toBeCloseTo(48 * 0.3 * 1.09, 6);
      expect(result!.measuredCost).toBeCloseTo(30 * 0.3 * 1.09, 6);
      // Without a published tariff for the site there is no price at all.
      expect(tariffPrice(metadata, { projectId: "project-1", scopeId: "project-1-root", tariffScheduleVersion: "", businessCalendarVersion: "calendar-v1" }, "Asia/Singapore")([{ date: "2026-11-18", expected: [1], measured: [0] }])).toBeNull();
    } finally {
      metadata.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
