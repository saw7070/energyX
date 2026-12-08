import { createMetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureEnergyIqBootstrap } from "../energy/energy-bootstrap.js";
import { materializeTestProjectSnapshot } from "../energy/energy-test-materialization.js";
import { createOrganisationTools } from "./organisation-tools.js";

/** The sample office (Singapore) with 0.25 kWh every 15 minutes on two meters from 1 to 30 September 2026. */
const PROJECT = "ngee-ann-polytechnic";
const METERS = [["mapping-lvl-6-total-office-light-8", "l6-total-light"], ["mapping-lvl-7-total-office-light-17", "l7-total-light"]] as const;
const SHA = "d".repeat(64);
const facts = () => {
  const rows = [];
  let row = 0;
  for (let at = Date.parse("2026-08-31T16:00:00.000Z"); at < Date.parse("2026-09-30T16:00:00.000Z"); at += 15 * 60_000) {
    for (const [meterPointId, scopeId] of METERS) {
      row += 1;
      rows.push({
        workspaceId: "default", projectId: PROJECT, importBatchId: "org-fixture", resource: "electricity" as const,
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

describe("advisor organisation tools", () => {
  const previousDuckDb = process.env.ENERGYIQ_DUCKDB_PATH;
  let root: string;
  let metadata: ReturnType<typeof createMetadataStore>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "advisor-org-tools-"));
    process.env.ENERGYIQ_DUCKDB_PATH = join(root, "energy.duckdb");
    metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
    ensureEnergyIqBootstrap(metadata);
    await materializeTestProjectSnapshot({
      metadataStore: metadata, databasePath: join(root, "energy.duckdb"), workspaceId: "default", projectId: PROJECT, timezone: "Asia/Singapore",
      batches: [{ importBatchId: "org-fixture", sourceSha256: SHA, rawReadings: [], normalizedReadings: [], intervalFacts: facts(), qualityEvents: [] }],
    });
  }, 120_000);

  afterEach(() => {
    metadata.close();
    if (previousDuckDb === undefined) delete process.env.ENERGYIQ_DUCKDB_PATH;
    else process.env.ENERGYIQ_DUCKDB_PATH = previousDuckDb;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("compares this site with the organisation's sites the user may read, with the Portfolio's figures", async () => {
    const tools = createOrganisationTools({ metadata, run: { actorUserId: "dev-user", workspaceId: "default", projectId: PROJECT }, now: () => new Date("2026-10-01T04:00:00.000Z") });
    expect(tools.tools.map(tool => tool.name)).toEqual(["organisation_sites_compare"]);
    const result = await tools.executeTool("organisation_sites_compare", { from: "2026-09-01", to: "2026-09-30" }) as {
      ok: boolean; period: { from: string; to: string }; thisSite: string; sites: Array<Record<string, unknown>>;
    };
    expect(result).toMatchObject({ ok: true, period: { from: "2026-09-01", to: "2026-09-30" } });
    const here = result.sites.find(site => site.thisSite === true)!;
    // Two meters at 24 kWh a day for 30 days; the sample site has four official meters, so its data reads as partial.
    expect(here).toMatchObject({ name: result.thisSite, status: "ok", usageKwh: 1440, averageDailyKwh: 48, dataStatus: "partial" });

    // Without dates: the last 30 complete days before today at the site.
    const recent = await tools.executeTool("organisation_sites_compare", {}) as { period: { from: string; to: string } };
    expect(recent.period).toEqual({ from: "2026-09-01", to: "2026-09-30" });
  }, 120_000);

  it("refuses bad dates, unknown tools and people who cannot read the organisation", async () => {
    const tools = createOrganisationTools({ metadata, run: { actorUserId: "dev-user", workspaceId: "default", projectId: PROJECT } });
    await expect(tools.executeTool("organisation_sites_compare", { from: "1 Sep" })).resolves.toMatchObject({ ok: false, code: "ORGANISATION_TOOL_ARGUMENTS_INVALID" });
    await expect(tools.executeTool("delete_everything", {})).resolves.toMatchObject({ ok: false, code: "ORGANISATION_TOOL_UNKNOWN" });
    metadata.users.createPasswordUser({ id: "outsider", email: "outsider@example.test", display_name: "Outsider" });
    const outsider = createOrganisationTools({ metadata, run: { actorUserId: "outsider", workspaceId: "default", projectId: PROJECT } });
    const result = await outsider.executeTool("organisation_sites_compare", { from: "2026-09-01", to: "2026-09-30" }) as { ok: boolean; sites?: unknown[] };
    expect(result.ok === false || (result.sites ?? []).length === 0).toBe(true);
  }, 120_000);
});
