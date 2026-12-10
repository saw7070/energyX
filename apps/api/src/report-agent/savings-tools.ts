import type { LocalDataGateway } from "@datafoundry/data-gateway";
import type { MetadataStore } from "@datafoundry/metadata";
import { verifiedSavingNotes, verifiedSavingStatusLabel, verifiedSavingSummary, type VerifiedSavingReport } from "@datafoundry/site-report";
import { z } from "zod";

import { resolveEnergyProjectCapabilities } from "../energy/energy-project-capabilities.js";
import { readVerifiedSavings } from "../energy/energy-savings-verification.js";
import type { ReportRun } from "./report-store.js";

/**
 * Lets the advisor answer "what have our changes saved?" with the figures the Savings page shows (Facility → Savings):
 * each change recorded on site, its verified saving against the 4 weeks before it, the range, and where it stands.
 * Read-only, for people who may read the site's reports.
 */
const schemas = { site_savings_list: z.object({}).strict() };
const descriptions: Record<keyof typeof schemas, string> = {
  site_savings_list: "List the changes recorded on this site (Facility → Savings) with each one's verified saving: kWh saved since the change against what the same meters normally used on the same kind of day in the 4 weeks before it, the percentage, the range allowing for normal day-to-day ups and downs, cost at the site's rate and carbon where known, days counted and left out, and a plain-English summary. Status is saving (the whole range is a saving), increase, unclear (the range still includes no change), too_early (fewer than 7 full days since), no_baseline or upcoming. Use it when asked what a change has saved, whether it worked, or for proof of savings. Never add up changes listed as overlapping. Read-only.",
};

export const SAVINGS_CHAT_INSTRUCTIONS = `
For what a change made on site has saved, use site_savings_list and quote its figures and range as given. Say "too early to tell" when its status is too_early or unclear, and never add together changes it lists as overlapping.
`;

export function createSavingsTools(input: {
  metadata: MetadataStore;
  dataGateway: LocalDataGateway;
  run: Pick<ReportRun, "actorUserId" | "workspaceId" | "projectId">;
  now?: () => Date;
}) {
  return {
    tools: Object.entries(schemas).map(([name, schema]) => ({ name, description: descriptions[name as keyof typeof schemas], parameters: z.toJSONSchema(schema) as Record<string, unknown> })),
    async executeTool(name: string, args: unknown): Promise<unknown> {
      if (name !== "site_savings_list") return { ok: false, code: "SAVINGS_TOOL_UNKNOWN" };
      const parsed = schemas.site_savings_list.safeParse(args ?? {});
      if (!parsed.success) return { ok: false, code: "SAVINGS_TOOL_ARGUMENTS_INVALID", issues: parsed.error.issues.map(issue => ({ path: issue.path, message: issue.message })) };
      try {
        const { actorUserId: userId, workspaceId, projectId } = input.run;
        const capabilities = resolveEnergyProjectCapabilities({ metadataStore: input.metadata, userId, workspaceId, projectId });
        if (!capabilities.readReports) return { ok: false, code: "ENERGYIQ_PROJECT_FORBIDDEN" };
        const read = await readVerifiedSavings({ metadataStore: input.metadata, dataGateway: input.dataGateway, workspaceId, projectId, userId, ...(input.now ? { now: input.now() } : {}) });
        return { ok: true, lastDate: read.lastDate, changes: read.savings.map(compactSaving) };
      } catch (error) {
        const raw = error instanceof Error ? error.message : "";
        return { ok: false, code: /^ENERGYIQ_[A-Z0-9_]+$/u.test(raw) ? raw : "SITE_SAVINGS_LIST_FAILED" };
      }
    },
  };
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

const compactSaving = (saving: VerifiedSavingReport) => {
  const figures = saving.figures;
  return {
    title: saving.title,
    changeDate: saving.changeDate,
    ...(saving.note ? { note: saving.note } : {}),
    measures: saving.scope === "site" ? "the whole site" : saving.meters.map(meter => meter.name),
    status: saving.status,
    statusLabel: verifiedSavingStatusLabel(saving.status),
    summary: verifiedSavingSummary(saving),
    notes: verifiedSavingNotes(saving),
    ...(saving.baseline ? { baseline: { from: saving.baseline.from, to: saving.baseline.to, daysCounted: saving.baseline.days, daysLeftOut: saving.baseline.excludedDays } } : {}),
    sinceChange: { from: saving.after.from, to: saving.after.to, daysCounted: saving.after.days, daysLeftOut: saving.after.missingDays + saving.after.unmatchedDays },
    ...(figures ? {
      figures: {
        expectedKwh: round(figures.expectedKwh), measuredKwh: round(figures.measuredKwh), savedKwh: round(figures.savedKwh),
        savedPct: figures.savedPct == null ? null : round(figures.savedPct), rangeKwh: { low: round(figures.lowKwh), high: round(figures.highKwh) },
        ...(figures.money ? { money: { currency: figures.money.currency, saved: round(figures.money.savedCost, 2), range: { low: round(figures.money.lowCost, 2), high: round(figures.money.highCost, 2) }, taxIncluded: figures.money.taxIncluded } } : {}),
        ...(figures.carbon ? { carbonKg: { saved: round(figures.carbon.savedKg), low: round(figures.carbon.lowKg), high: round(figures.carbon.highKg) } } : {}),
      },
    } : {}),
    ...(saving.expectedKwhPerMonth ? { expectedKwhPerMonth: saving.expectedKwhPerMonth } : {}),
    ...(saving.overlaps.length ? { overlapsWith: saving.overlaps.map(item => item.title) } : {}),
  };
};
