import { LocalDataGateway } from "@datafoundry/data-gateway";
import { createMetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureEnergyIqBootstrap } from "../energy/energy-bootstrap.js";
import { clearVerifiedSavingsCache } from "../energy/energy-savings-verification.js";
import { materializeTestProjectSnapshot } from "../energy/energy-test-materialization.js";
import { createSavingsTools } from "./savings-tools.js";

/**
 * The advisor's view of proof of savings, end to end on real published readings: the sample office (Singapore) from
 * 20 October to 8 December 2026, made-up figures. Level 6 lights use 1 kWh an hour, alternately 4% more and 4% less
 * each day, and 30% less from 18 November after a change; level 7 lights stay as they were.
 */
const PROJECT = "ngee-ann-polytechnic";
const LEVEL_6 = "mapping-lvl-6-total-office-light-8";
const LEVEL_7 = "mapping-lvl-7-total-office-light-17";
const METERS = [[LEVEL_6, "l6-total-light"], [LEVEL_7, "l7-total-light"]] as const;
const SHA = "e".repeat(64);
const facts = () => {
  const rows = [];
  let row = 0;
  for (let at = Date.parse("2026-10-19T16:00:00.000Z"); at < Date.parse("2026-12-08T16:00:00.000Z"); at += 15 * 60_000) {
    const localDate = new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
    const wobble = Number(localDate.slice(8)) % 2 ? 1.04 : 0.96;
    for (const [meterPointId, scopeId] of METERS) {
      row += 1;
      const usageKwh = 0.25 * wobble * (meterPointId === LEVEL_6 && localDate > "2026-11-17" ? 0.7 : 1);
      rows.push({
        workspaceId: "default", projectId: PROJECT, importBatchId: "savings-fixture", resource: "electricity" as const,
        meterPointId, scopeId, sourceLabel: meterPointId, category: "load", meterRole: "total",
        intervalStart: new Date(at).toISOString(), intervalEnd: new Date(at + 15 * 60_000).toISOString(), elapsedMinutes: 15,
        activeEnergyKwh: row, previousActiveEnergyKwh: row - 1, rawDeltaKwh: usageKwh, usageKwh, averageKw: usageKwh * 4,
        qualityStatus: "ok", localDate, localHour: new Date(at + 8 * 3_600_000).getUTCHours(),
        dayType: "weekday", sourceFile: "fixture.xlsx", sourceSha256: SHA, sourceReadingKind: "interval_usage" as const,
      });
    }
  }
  return rows;
};

describe("advisor savings tools", () => {
  const previousDuckDb = process.env.ENERGYIQ_DUCKDB_PATH;
  let root: string;
  let metadata: ReturnType<typeof createMetadataStore>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "advisor-savings-tools-"));
    process.env.ENERGYIQ_DUCKDB_PATH = join(root, "energy.duckdb");
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
    ensureEnergyIqBootstrap(metadata);
    await materializeTestProjectSnapshot({
      metadataStore: metadata, databasePath: join(root, "energy.duckdb"), workspaceId: "default", projectId: PROJECT, timezone: "Asia/Singapore",
      batches: [{ importBatchId: "savings-fixture", sourceSha256: SHA, rawReadings: [], normalizedReadings: [], intervalFacts: facts(), qualityEvents: [] }],
    });
    clearVerifiedSavingsCache();
  }, 120_000);

  afterEach(() => {
    metadata.close();
    if (previousDuckDb === undefined) delete process.env.ENERGYIQ_DUCKDB_PATH;
    else process.env.ENERGYIQ_DUCKDB_PATH = previousDuckDb;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("lists each change with the saving verified from the meters it affects", async () => {
    const targets = metadata.energyIq.targets;
    const now = new Date("2026-12-09T04:00:00.000Z");
    targets.createSavingsCheck(PROJECT, { name: "Level 6 lights: motion sensors", changeDate: "2026-11-17", meterIds: [LEVEL_6], expectedKwhPerMonth: 200 }, "dev-user", now);
    targets.createSavingsCheck(PROJECT, { name: "Level 7 lights: new timer", changeDate: "2026-11-17", meterIds: [LEVEL_7] }, "dev-user", now);
    targets.createSavingsCheck(PROJECT, { name: "Signage off at night", changeDate: "2026-12-05", meterIds: [LEVEL_7] }, "dev-user", now);

    const tools = createSavingsTools({ metadata, dataGateway: new LocalDataGateway(metadata), run: { actorUserId: "dev-user", workspaceId: "default", projectId: PROJECT }, now: () => now });
    expect(tools.tools.map(tool => tool.name)).toEqual(["site_savings_list"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await tools.executeTool("site_savings_list", {}) as { ok: true; lastDate: string; changes: Array<Record<string, any>> };
    expect(result).toMatchObject({ ok: true, lastDate: "2026-12-08" });
    const byTitle = new Map(result.changes.map(change => [change.title, change]));

    const level6 = byTitle.get("Level 6 lights: motion sensors")!;
    expect(level6).toMatchObject({ status: "saving", statusLabel: "Saving confirmed", baseline: { from: "2026-10-20", to: "2026-11-16", daysCounted: 28, daysLeftOut: 0 }, sinceChange: { from: "2026-11-18", to: "2026-12-08", daysCounted: 21, daysLeftOut: 0 }, expectedKwhPerMonth: 200 });
    expect(level6.figures.savedPct).toBeCloseTo(30, 0);
    expect(level6.figures.rangeKwh.low).toBeGreaterThan(0);
    expect(level6.summary).toMatch(/^Since 17 Nov, this change has saved about \d+ kWh/);
    expect(level6).not.toHaveProperty("overlapsWith");

    // Nothing changed on level 7: no saving to claim.
    const level7 = byTitle.get("Level 7 lights: new timer")!;
    expect(level7.status).toBe("unclear");
    expect(Math.abs(level7.figures.savedPct)).toBeLessThan(2);
    expect(level7.overlapsWith).toEqual(["Signage off at night"]);
    expect(byTitle.get("Signage off at night")).toMatchObject({ status: "too_early", sinceChange: { daysCounted: 3 } });
  }, 60_000);

  it("refuses unknown tools and arguments", async () => {
    const tools = createSavingsTools({ metadata, dataGateway: new LocalDataGateway(metadata), run: { actorUserId: "dev-user", workspaceId: "default", projectId: PROJECT } });
    expect(await tools.executeTool("site_savings_delete", {})).toMatchObject({ ok: false, code: "SAVINGS_TOOL_UNKNOWN" });
    expect(await tools.executeTool("site_savings_list", { all: true })).toMatchObject({ ok: false, code: "SAVINGS_TOOL_ARGUMENTS_INVALID" });
  });
});
