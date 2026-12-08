import type { MetadataStore } from "@datafoundry/metadata";
import { z } from "zod";

import { buildPortfolio, localDate, shiftDate, type PortfolioSite } from "../energy/energy-portfolio.js";
import type { ReportRun } from "./report-store.js";

/**
 * Lets the advisor compare the site it is working on with the organisation's other sites, as the Portfolio page does:
 * the same figures (kWh, average day, peak demand, after-hours share, cost, carbon, kWh per m², budget), for the sites
 * the person asking may read reports for. Read-only.
 */
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const schemas = {
  organisation_sites_compare: z.object({
    from: date.optional().describe("First local date, YYYY-MM-DD. Leave out both dates for the last 30 complete days."),
    to: date.optional().describe("Last local date, YYYY-MM-DD (inclusive), at most 400 days after from."),
  }).strict(),
};
const descriptions: Record<keyof typeof schemas, string> = {
  organisation_sites_compare: "Compare this site with the organisation's other sites the user may read: total kWh, kWh on an average day, peak kW, change against the period before, after-hours share, cost in each site's own currency (never add currencies), carbon, kWh per m² where a floor area is set, data coverage and budget status. Use it when asked how this site compares with others, which site uses most, or for a cross-site summary. Sites differ in size and use: compare averages, after-hours share and kWh per m² rather than raw totals, and say when a site's data is partial. Read-only.",
};

export const ORGANISATION_CHAT_INSTRUCTIONS = `
To compare this site with the organisation's other sites, use organisation_sites_compare. It returns only sites the user may read. Name sites as given, keep each site's own currency, and point out partial data.
`;

export function createOrganisationTools(input: {
  metadata: MetadataStore;
  run: Pick<ReportRun, "actorUserId" | "workspaceId" | "projectId">;
  now?: () => Date;
}) {
  return {
    tools: Object.entries(schemas).map(([name, schema]) => ({ name, description: descriptions[name as keyof typeof schemas], parameters: z.toJSONSchema(schema) as Record<string, unknown> })),
    async executeTool(name: string, args: unknown): Promise<unknown> {
      if (name !== "organisation_sites_compare") return { ok: false, code: "ORGANISATION_TOOL_UNKNOWN" };
      const parsed = schemas.organisation_sites_compare.safeParse(args ?? {});
      if (!parsed.success) return { ok: false, code: "ORGANISATION_TOOL_ARGUMENTS_INVALID", issues: parsed.error.issues.map(issue => ({ path: issue.path, message: issue.message })) };
      try {
        const project = input.metadata.energyIq.getProject(input.run.projectId);
        const yesterday = shiftDate(localDate((input.now ?? (() => new Date()))(), project.timezone), -1);
        const to = parsed.data.to ?? yesterday;
        const from = parsed.data.from ?? shiftDate(to, -29);
        const user = input.metadata.users.getById({ user_id: input.run.actorUserId });
        const portfolio = await buildPortfolio({ metadataStore: input.metadata, user, workspaceId: input.run.workspaceId, period: { from, to } });
        return {
          ok: true,
          organisation: portfolio.workspaceName,
          period: portfolio.period,
          thisSite: project.name,
          sites: portfolio.sites.map(site => compactSite(site, site.projectId === input.run.projectId)),
          totals: portfolio.totals,
        };
      } catch (error) {
        const raw = error instanceof Error ? error.message : "";
        return { ok: false, code: /^ENERGYIQ_[A-Z0-9_]+$/u.test(raw) ? raw : "ORGANISATION_SITES_COMPARE_FAILED" };
      }
    },
  };
}

const compactSite = (site: PortfolioSite, current: boolean) => ({
  name: site.name,
  ...(current ? { thisSite: true } : {}),
  status: site.status,
  ...(site.reason ? { reason: site.reason } : {}),
  dataStatus: site.dataStatus,
  coveragePct: site.coveragePct,
  usageKwh: site.usageKwh,
  averageDailyKwh: site.averageDailyKwh,
  peakKw: site.peakKw,
  ...(site.peakAt ? { peakAt: site.peakAt } : {}),
  changePct: site.changePct,
  ...(site.afterHoursSharePct !== undefined ? { afterHoursSharePct: site.afterHoursSharePct } : {}),
  ...(site.cost ? { cost: site.cost } : {}),
  carbonKg: site.carbonKg,
  ...(site.kwhPerSqm !== undefined ? { kwhPerSqm: site.kwhPerSqm, floorAreaSqm: site.floorAreaSqm } : {}),
  ...(site.budget ? { budget: site.budget } : {}),
  ...(site.country ? { country: site.country } : {}),
});
