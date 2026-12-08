import type { MetadataStore } from "@datafoundry/metadata";

import { createMailDelivery, type MailDelivery } from "../email/mail-delivery.js";
import { defineBackgroundJob } from "../observability/background-jobs.js";
import { logger } from "../observability/logger.js";
import { invoiceHasReadingIssues, issueBillingInvoices, prepareBillingMonth, previousBillingMonth } from "./energy-billing.js";
import { emailBillingInvoices } from "./energy-billing-email.js";
import { localDate } from "./energy-portfolio.js";
import { readerForWorkspace } from "./energy-recipients.js";

/**
 * Once a month per site that asks for it (Billing → Settings → "Prepare invoices each month"): on the 1st, after the
 * night's readings are in, last month's invoices are prepared as drafts. With "Issue them too", drafts whose readings
 * are complete are issued straight away; any with missing or estimated readings stay drafts for someone to check.
 * With "Email invoices to tenants when they are issued", the invoices issued here are emailed too (never one that has
 * already gone out). A month is done once per site; a failed attempt is tried again each hour until the 7th. Off with
 * ENERGYIQ_BILLING_DRAFTS_ENABLED=false.
 */
const CHECK_INTERVAL_MS = 60 * 60_000;
/** Late enough that the nightly update (02:00) and its retries are in. */
const PREPARE_FROM_LOCAL_HOUR = 7;
const LAST_TRY_DAY = 7;
const log = logger.child({ component: "billing-drafts" });

export type EnergyBillingWorker = { start(): void; stop(): void; runOnce(): Promise<void> };

export const createEnergyBillingWorker = (input: {
  metadataStore: MetadataStore;
  fallbackReaderUserId?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  prepare?: typeof prepareBillingMonth;
  delivery?: MailDelivery;
}): EnergyBillingWorker => {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const prepare = input.prepare ?? prepareBillingMonth;
  let delivery = input.delivery;
  const job = defineBackgroundJob("billing-drafts", { staleAfterMs: 3 * CHECK_INTERVAL_MS });
  let timer: NodeJS.Timeout | undefined;
  let kickoff: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  const billing = input.metadataStore.energyIq.billing;

  const runOnce = (): Promise<void> => {
    running ??= (async () => {
      job.heartbeat();
      for (const projectId of billing.listMonthlyDraftProjects()) {
        try {
          const project = input.metadataStore.energyIq.getProject(projectId);
          if (project.status !== "published") continue;
          const at = now();
          const today = localDate(at, project.timezone);
          const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: project.timezone, hour: "2-digit", hourCycle: "h23" }).format(at));
          const dayOfMonth = Number(today.slice(8, 10));
          if (dayOfMonth === 1 && hour < PREPARE_FROM_LOCAL_HOUR) continue;
          const month = previousBillingMonth(today);
          if (billing.findRun(projectId, month.key)) continue;
          if (dayOfMonth > LAST_TRY_DAY) {
            // Turned on mid-month, or every try failed: leave the month to be prepared by hand.
            billing.recordRun(projectId, month.key, "skipped:late", at);
            continue;
          }
          const reader = readerForWorkspace(input.metadataStore, project.workspace_id, input.fallbackReaderUserId);
          if (!reader) continue;
          const view = await prepare({ metadataStore: input.metadataStore, user: reader, workspaceId: project.workspace_id, projectId, month, today });
          const settings = billing.getSettings(projectId);
          const drafts = view.invoices.filter((invoice) => invoice.status === "draft");
          const ready = settings?.autoIssue ? drafts.filter((invoice) => !invoiceHasReadingIssues(invoice)) : [];
          const issued = ready.length > 0
            ? issueBillingInvoices({ metadataStore: input.metadataStore, projectId, monthKey: month.key, userId: reader.id, issueDate: today, invoiceIds: ready.map((invoice) => invoice.id) })
            : [];
          let emailed = "";
          if (settings?.emailOnIssue && issued.length > 0) {
            delivery ??= createMailDelivery(env);
            const email = await emailBillingInvoices({ metadataStore: input.metadataStore, projectId, invoices: issued, delivery, trigger: "auto", today, now });
            emailed = email.mode === "off" ? ";emailed:off" : `;emailed:${email.sent.length}`;
            if (email.failed.length > 0) log.warn("email failed", { project_id: projectId, month: month.key, failed: email.failed.length });
          }
          billing.recordRun(projectId, month.key, `prepared:${drafts.length};issued:${ready.length}${emailed}`, at);
          log.info("prepared", { project_id: projectId, month: month.key, drafts: drafts.length, issued: ready.length });
          job.succeeded(projectId);
        } catch (error) {
          log.warn("failed", { project_id: projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
          job.failed(error, projectId);
        }
      }
      job.succeeded();
    })().finally(() => {
      running = undefined;
    });
    return running;
  };

  return {
    start() {
      if (timer || env.ENERGYIQ_BILLING_DRAFTS_ENABLED?.trim().toLowerCase() === "false") return;
      job.start();
      timer = setInterval(() => void runOnce(), CHECK_INTERVAL_MS);
      timer.unref();
      kickoff = setTimeout(() => void runOnce(), 120_000);
      kickoff.unref();
    },
    stop() {
      if (timer) job.stop();
      if (timer) clearInterval(timer);
      if (kickoff) clearTimeout(kickoff);
      timer = undefined;
      kickoff = undefined;
    },
    runOnce,
  };
};
