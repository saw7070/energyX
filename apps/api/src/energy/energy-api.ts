import { readEnergyProjectInformation } from "./energy-project-information.js";
import { resolveEnergyProjectCapabilities } from "./energy-project-capabilities.js";
import { resolveEnergyPublishedMeterPoints } from "./energy-query-context.js";
import { projectExplorerMeters } from "./energy-explorer-meters.js";
import {
  createErrorResult,
  createSuccessResult,
  filterAiFindingPresentationEvidence,
  parseAiFindingPresentation,
  reportTimeBasisFromContext,
  type AdditionalAiInsightEvaluationBatch,
  type AdditionalAiInsightEvaluationHumanReview,
  type AdditionalAiInsightHumanScores,
  type AdditionalAiInsightTransitionEvaluationRecord,
  type AppErrorCode,
  type ReportTimeBasis,
} from "@datafoundry/contracts";
import {
  assertEnergyCurrentSnapshotFacts,
  ENERGY_FACT_WRITER_CONTRACT_VERSION,
  ENERGY_FACT_WRITER_HISTORICAL_CONTRACT_VERSIONS,
  readEnergyAnalysisEligibleCoverage,
  readEnergyFactCoverage,
  readEnergyMeterDataHealth,
  readEnergyMeterIntervalCoverage,
} from "@datafoundry/data-gateway";
import { localDayStarts, resolveDataAvailabilityPeriod, startAtFirstReading, summariseDataAvailability } from "./energy-data-availability.js";
import { readOfflineMeters } from "./energy-live-status.js";
import { readIdleWhenQuietMeters } from "./energy-idle-meters.js";
import { isEnergyIqReadingRetentionMonths, normalizeProjectRegion, type EnergyIqProjectRegion, type MetadataStore } from "@datafoundry/metadata";
import type {
  EnergyIqPermissionArea,
  EnergyIqAcademicCalendarPeriod,
  EnergyIqDataSnapshotRecord,
  EnergyIqImportBatchRecord,
  EnergyIqOperatingCalendarEntry,
  EnergyIqOperatingDay,
  EnergyIqOperatingTimeRange,
  EnergyIqOverviewAiArtifactIdentity,
  EnergyIqOverviewAiArtifactRecord,
  EnergyIqOverviewCadence,
  EnergyIqPolicyOwner,
  EnergyIqProjectSetupDocument,
  EnergyIqSavedAnalysisRecord,
  EnergyIqSourceSyncRunRecord,
  EnergyIqTariffScheduleEntry,
  EnergyIqTemplateDraftDocument,
  EnergyIqTemplateRevisionRecord,
  UserRecord,
} from "@datafoundry/metadata";
import {
  activeEnergyIqImportBatches,
  createDefaultTemplateDocument,
  createEnergyIqSourceManifest,
  fingerprintEnergyIqMeterMapping,
  parseEnergyIqTemplateChangeProposalValue,
  resolveEnergyIqMaterializationBlockingReasons,
  resolveEnergyIqProjectDataReadiness,
} from "@datafoundry/metadata";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";

import type { ConfigApiContext, ConfigApiResponse } from "../routes/types.js";
import { AuthError } from "../auth/service.js";
import { EnergyTeamAccessService } from "./energy-team-access.js";
import { readEnergyFacilityView } from "./energy-facility-view.js";
import { can as canDo, resolveEnergyPermissions } from "./energy-permissions.js";
import { readMultipartUpload } from "../upload-parser.js";
import {
  executeEnergyScopeAnalysisWithLatestAvailable,
  resolveEnergyCurrentOverviewPeriodBasis,
  selectEnergyCurrentOverviewPeriod,
  laterCutoff,
  selectEnergyFirstReadingDay,
  selectEnergyLatestAvailableDay,
  selectEnergyLatestCompleteDay,
  type EnergyScopeAnalysis,
} from "./energy-analysis.js";
import { inspectEnergyExcelWorkbook } from "./energy-excel-import.js";
import { inspectEnergyTuyaArtifact } from "./energy-tuya-import.js";
import { NGEE_ANN_DAILY_ANOMALY_RULE_REVISION_ID } from "./energy-bootstrap.js";
import {
  ENERGY_EXCEL_INTERVAL_MATRIX_MATERIALIZER_CONTRACT_VERSION,
  ENERGY_EXCEL_MATERIALIZER_CONTRACT_VERSION,
  ENERGY_EXCEL_HISTORICAL_MATERIALIZER_CONTRACT_VERSIONS,
  ENERGY_TUYA_MATERIALIZER_CONTRACT_VERSION,
  isEnergyImportMaterializationCurrent,
} from "./energy-import-materializer.js";
import {
  publishEnergyProjectManifestAtomically,
  withEnergyProjectPublicationReadLock,
  withRecoveredEnergyProjectPublicationLock,
} from "./energy-project-materialization.js";
import {
  createEnergyTuyaSyncRunner,
  resolveLatestCompleteSingaporeDayEnd,
  extendTuyaSyncWindowForLateReadings,
  oldestRetainedTuyaReadingMs,
  resolveScheduledTuyaSyncWindow,
} from "./energy-tuya-sync-runner.js";
import { resolveNextSingaporeLocalHour } from "./energy-tuya-scheduler.js";
import {
  registeredEnergyLiveConnectionScheduler,
  type EnergyLiveConnectionScheduler,
} from "./energy-live-connection-scheduler.js";
import { markSiteAlertRead, readSiteAlerts } from "./energy-site-alerts.js";
import { readLiveSiteReadings } from "./energy-live-readings.js";
import {
  addLiveConnectionMeters,
  buildLiveConnectionStarter,
  checkLiveConnection,
  disconnectLiveConnection,
  listLiveConnectionDevices,
  listLiveConnectionNewDevices,
  readLiveConnection,
  requireSyncable,
  resolveLiveConnectionDeviceList,
  saveLiveConnectionAccount,
  saveLiveConnectionMatches,
  saveLiveConnectionSchedule,
  type LiveConnectionDependencies,
} from "./energy-live-connection.js";
import {
  createOverviewAiArtifactIdentity,
  queueCurrentProjectOverviewAiArtifact,
} from "./overview-ai-artifact.js";
import { EnergyAdminAccessService } from "./energy-admin-access.js";
import { csvBody, organisationActivityResponse } from "./energy-organisation-activity.js";
import { extractDeviceListFromImage } from "./energy-device-list-vision.js";
import {
  materializeCurrentProjectOverviewProjection,
  prewarmProjectAnalysisContextPackage,
  prewarmPublishedProjectOverviewProjections,
  readCurrentProjectOverviewLifecycle,
  readCurrentProjectOverviewProjection,
  resolveAllAvailableProjectAnalysisIdentity,
  resolveCurrentProjectOverviewIdentity,
  resolveProjectAnalysis,
  resolveProjectOverviewProfile,
  resolvePublishedEnergyQueryContext,
  toSafeProjectAnalysisIdentity,
  type ProjectAnalysisSnapshot,
} from "./project-analysis-resolver.js";
import {
  resolveProjectOverviewDailyUsageAnomalyDetail,
  toProjectOverviewReadModel,
} from "./project-overview-read-model.js";
import { projectOverviewMinimumFromMaterializedProjection } from "./project-overview-minimum.js";
import {
  resolveEnergyAccessContext,
  resolveEnergyPublishedHierarchyNodes,
  resolveEnergyQueryContext,
  type EnergyPeriod,
  type EnergyQueryContextRequest
} from "./energy-query-context.js";
import {
  PRESCHOOL_SECTION_IDS,
  isPreschoolSectionId,
  type PreschoolOverviewAiReadModel,
} from "./preschool-overview-ai-contracts.js";
import {
  PRESCHOOL_HTML_AI_SLOT_IDS,
  type PreschoolHtmlAiSlotId,
} from "./preschool-html-ai-slot.js";
import {
  inspectLatestAuthoritativeEnergyContextSnapshots,
  type SessionEnergyContextDto,
} from "./session-energy-context.js";
import {
  composePreschoolOverviewAiReadModel,
  composePreschoolOverviewAiReadModelV3,
} from "./preschool-overview-ai-read-model.js";
import { createProjectOverviewAdminReadinessService } from "./project-overview-admin-readiness.js";
import {
  findProjectOverviewAiAdapter,
  projectOverviewAiReadModelMatchesIdentity,
  type ProjectOverviewAiReadModel,
} from "./project-overview-ai-adapter.js";
import { createProjectHarnessConfigurationReader } from "./project-harness-configuration.js";
import { createProjectAiOperationsReader } from "./project-ai-operations.js";
import {
  operatingCalendarCoversOverviewLookback,
  resolveOverviewCalendarLookbackRequirement,
} from "./project-overview-release-readiness.js";
import type { PreschoolOverviewAiRetryTarget } from "./preschool-overview-ai-page-workflow.js";
import {
  createTuyaOpenApiClient,
  createTuyaOpenApiClientFor,
  type TuyaCredentials,
  type TuyaOpenApiClient,
  type TuyaEnergySyncInput,
  type TuyaReportLogArtifact,
} from "./tuya-openapi-client.js";
import {
  resolveEnergyTuyaProjectConnector,
  type EnergyTuyaProjectConnector,
} from "./energy-tuya-connector.js";

const EXPLORER_ANALYSIS_CACHE_LIMIT = 100;
const explorerAnalysisCache = new Map<string, EnergyScopeAnalysis>();
const explorerAnchoredWindowCache = new Map<string, { localFrom: string; localTo: string }>();
// Identical analyses requested at the same time (several panels on one page, a double render, two people)
// share one computation instead of queueing duplicates on the project's DuckDB file.
const explorerAnalysisInFlight = new Map<string, Promise<EnergyScopeAnalysis>>();
const explorerAnchoredWindowInFlight = new Map<string, Promise<{ localFrom: string; localTo: string } | null>>();
const shareInFlight = <T>(inFlight: Map<string, Promise<T>>, key: string | null, run: () => Promise<T>): Promise<T> => {
  if (!key) return run();
  const pending = inFlight.get(key);
  if (pending) return pending;
  const next = run().finally(() => inFlight.delete(key));
  inFlight.set(key, next);
  return next;
};
/** Map lookup that keeps recently used entries from being evicted first. */
const touch = <T>(cache: Map<string, T>, key: string | null): T | undefined => {
  if (!key) return undefined;
  const value = cache.get(key);
  if (value !== undefined) { cache.delete(key); cache.set(key, value); }
  return value;
};

type EnergyApiDependencies = {
  selectCurrentOverviewPeriod: typeof selectEnergyCurrentOverviewPeriod;
  readAnalysisEligibleCoverage?: typeof readEnergyAnalysisEligibleCoverage;
  resolveCurrentProjectOverviewIdentity?: typeof resolveCurrentProjectOverviewIdentity;
  materializeCurrentOverviewProjection?: typeof materializeCurrentProjectOverviewProjection;
  prewarmAnalysisContextPackage?: typeof prewarmProjectAnalysisContextPackage;
  prewarmPublishedOverviewProjections?: typeof prewarmPublishedProjectOverviewProjections;
  readCurrentOverviewLifecycle?: typeof readCurrentProjectOverviewLifecycle;
  readCurrentOverviewProjection?: typeof readCurrentProjectOverviewProjection;
  syncTuyaEnergyReadings?: (input: TuyaEnergySyncInput) => Promise<TuyaReportLogArtifact>;
  resolveTuyaProjectConnector?: typeof resolveEnergyTuyaProjectConnector;
  extractDeviceListFromImage?: typeof extractDeviceListFromImage;
  createTuyaClient?: (credentials: TuyaCredentials) => TuyaOpenApiClient;
  createTuyaEnvironmentClient?: () => TuyaOpenApiClient;
  liveConnectionScheduler?: () => Pick<EnergyLiveConnectionScheduler, "requestSync" | "isRunning"> | undefined;
};

const DEFAULT_ENERGY_API_DEPENDENCIES: EnergyApiDependencies = {
  selectCurrentOverviewPeriod: selectEnergyCurrentOverviewPeriod,
  readAnalysisEligibleCoverage: readEnergyAnalysisEligibleCoverage,
  resolveCurrentProjectOverviewIdentity,
  materializeCurrentOverviewProjection: materializeCurrentProjectOverviewProjection,
  prewarmAnalysisContextPackage: prewarmProjectAnalysisContextPackage,
  prewarmPublishedOverviewProjections: prewarmPublishedProjectOverviewProjections,
  readCurrentOverviewLifecycle: readCurrentProjectOverviewLifecycle,
  readCurrentOverviewProjection: readCurrentProjectOverviewProjection,
  syncTuyaEnergyReadings: (input) => createTuyaOpenApiClientFor(input.credentials).syncEnergyReadings(input),
  resolveTuyaProjectConnector: resolveEnergyTuyaProjectConnector,
  createTuyaClient: (credentials) => createTuyaOpenApiClient(credentials),
  liveConnectionScheduler: registeredEnergyLiveConnectionScheduler,
};

const materializeConfiguredCurrentOverview = async (input: {
  context: Required<ConfigApiContext>;
  dependencies: EnergyApiDependencies;
  user: UserRecord;
  projectId: string;
  beforePublish?: Parameters<typeof materializeCurrentProjectOverviewProjection>[0]["beforePublish"];
}) => {
  if (!resolveProjectOverviewProfile(input.context.metadataStore, input.projectId)) return undefined;
  try {
    return await (input.dependencies.materializeCurrentOverviewProjection
      ?? DEFAULT_ENERGY_API_DEPENDENCIES.materializeCurrentOverviewProjection!)({
      metadataStore: input.context.metadataStore,
      dataGateway: input.context.dataGateway,
      user: input.user,
      workspaceId: input.context.workspaceId,
      projectId: input.projectId,
      ...(input.beforePublish ? { beforePublish: input.beforePublish } : {}),
    });
  } catch (error) {
    if (error instanceof Error && (
      error.message === "ENERGYIQ_CURRENT_OVERVIEW_PERIOD_NOT_FOUND"
      || error.message === "ENERGYIQ_CURRENT_OVERVIEW_COVERAGE_NOT_FOUND"
      || error.message === "ENERGYIQ_OVERVIEW_PROJECTION_NOT_READY"
    )) return undefined;
    throw error;
  }
};

const prewarmConfiguredAnalysisContext = (input: {
  context: Required<ConfigApiContext>;
  dependencies: EnergyApiDependencies;
  user: UserRecord;
  projectId: string;
  trigger?: NonNullable<Parameters<typeof prewarmProjectAnalysisContextPackage>[0]["trigger"]>;
}) => (input.dependencies.prewarmAnalysisContextPackage
  ?? DEFAULT_ENERGY_API_DEPENDENCIES.prewarmAnalysisContextPackage!)({
  metadataStore: input.context.metadataStore,
  dataGateway: input.context.dataGateway,
  user: input.user,
  workspaceId: input.context.workspaceId,
  projectId: input.projectId,
  scopeId: "project",
  resource: "electricity",
  ...(input.trigger ? { trigger: input.trigger } : {}),
});

const toAnalysisContextPrewarmReadModel = (
  prewarm: Awaited<ReturnType<typeof prewarmProjectAnalysisContextPackage>>,
) => prewarm.status === "not_ready"
  ? prewarm
  : {
      status: prewarm.status,
      projectionRef: prewarm.contextPackage.projectionRef,
      identity: toSafeProjectAnalysisIdentity(prewarm.contextPackage.identity),
    };

const toCurrentOverviewProjectionReadModel = (
  projection: Awaited<ReturnType<typeof readCurrentProjectOverviewProjection>>,
) => ({
  ...toProjectOverviewReadModel(projection.resolution),
  overviewContext: {
    contract: "energyiq-overview-context-reference@1",
    projectionRef: projection.contextPackage.projectionRef,
    identity: projection.contextPackage.identity,
    evidenceRefs: projection.contextPackage.evidenceRefs,
  },
});

type ExplorerPeriodSelectionInput = Parameters<typeof selectEnergyLatestCompleteDay>[0];

/** Share of a day's expected readings that must have arrived for an explorer window to end on it. */
const EXPLORER_MINIMUM_VALID_SHARE = 0.5;

/** A site that started sending partway through the window starts its window on its first reading, not before it. */
const startExplorerWindowOnFirstReading = async (
  input: ExplorerPeriodSelectionInput,
  window: { localFrom: string; localTo: string },
): Promise<{ localFrom: string; localTo: string }> => {
  try {
    const firstReadingDate = await selectEnergyFirstReadingDay({ ...input, ...window });
    return firstReadingDate ? { ...window, localFrom: firstReadingDate } : window;
  } catch (error) {
    if (error instanceof Error && error.message === "ENERGYIQ_CURRENT_OVERVIEW_COVERAGE_NOT_FOUND") return window;
    throw error;
  }
};

const resolveExplorerAnchoredWindow = async (
  input: ExplorerPeriodSelectionInput & {
    analysisWindow: "latest-complete-day" | "current-overview-28d" | "current-month-to-date";
  },
): Promise<{ localFrom: string; localTo: string }> => {
  if (input.analysisWindow === "current-overview-28d" || input.analysisWindow === "current-month-to-date") {
    const periodBasis = resolveEnergyCurrentOverviewPeriodBasis(input.analysisWindow);
    const select = async (minimumValidShare?: number) => {
      try {
        return await selectEnergyCurrentOverviewPeriod({ ...input, periodBasis, ...(minimumValidShare === undefined ? {} : { minimumValidShare }) });
      } catch (error) {
        if (error instanceof Error && error.message === "ENERGYIQ_CURRENT_OVERVIEW_PERIOD_NOT_FOUND") return null;
        throw error;
      }
    };
    try {
      // The latest day every meter reported in full, or a later day with at least half its readings. These pages show
      // each meter's own gaps, so one meter offline (for days, or since the site started) must not hold the window on
      // the last day everything worked, nor shrink it to a single day.
      const [full, mostly] = await Promise.all([select(), select(EXPLORER_MINIMUM_VALID_SHARE)]);
      const chosen = laterCutoff(full, mostly);
      if (chosen) {
        return await startExplorerWindowOnFirstReading(input, {
          localFrom: chosen.period.localFrom,
          localTo: chosen.cutoffLocalDate,
        });
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "ENERGYIQ_CURRENT_OVERVIEW_COVERAGE_NOT_FOUND") throw error;
    }
  } else {
    try {
      const selected = await selectEnergyLatestCompleteDay(input);
      return {
        localFrom: selected.period.localFrom,
        localTo: selected.period.localFrom,
      };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "ENERGYIQ_LATEST_COMPLETE_DAY_NOT_FOUND") {
        throw error;
      }
    }
  }
  const fallback = await selectEnergyLatestAvailableDay(input);
  return {
    localFrom: fallback.period.localFrom,
    localTo: fallback.period.localFrom,
  };
};

export const handleEnergyApiRequest = async (
  request: IncomingMessage,
  segments: string[],
  context: Required<ConfigApiContext>,
  dependencies: EnergyApiDependencies = DEFAULT_ENERGY_API_DEPENDENCIES,
): Promise<ConfigApiResponse> => {
  try {
    const user = context.metadataStore.users.getById({ user_id: context.userId });
    if (segments[0] === "admin" && segments[1] === "system-health" && segments.length === 2 && request.method === "GET") {
      const { handleSystemHealthApi } = await import("./energy-system-health.js");
      return await handleSystemHealthApi(context, user);
    }
    if (segments[0] === "admin" && segments[1] === "telegram-bot") {
      const { handleTelegramBotAdminApi } = await import("./energy-telegram-bot-api.js");
      const response = await handleTelegramBotAdminApi(request, segments, context, user, { readJsonBody });
      if (response) return response;
    }
    if (segments[0] === "ai" || (segments[0] === "admin" && segments[1] === "ai")) {
      const { handleAiApi } = await import("./energy-ai-api.js");
      const response = await handleAiApi(request, segments, context, user, { readJsonBody });
      if (response) return response;
    }
    if (segments[0] === "portfolio" || segments[0] === "report-schedules"
      || (segments[0] === "projects" && (segments[2] === "targets" || segments[2] === "savings-checks"))) {
      const { handlePortfolioApi } = await import("./energy-portfolio-api.js");
      const response = await handlePortfolioApi(request, segments, context, user, { readJsonBody });
      if (response) return response;
    }
    if (segments[0] === "projects" && segments[2] === "billing") {
      const { handleBillingApi } = await import("./energy-billing-api.js");
      const response = await handleBillingApi(request, segments, context, user, { readJsonBody });
      if (response) return response;
    }
    if (segments[0] === "projects" && segments[2] === "meter-alerts") {
      const { handleMeterAlertsApi } = await import("./energy-meter-alerts-api.js");
      const response = await handleMeterAlertsApi(request, segments, context, user, { readJsonBody });
      if (response) return response;
    }
    if (segments[0] === "projects" && segments[2] === "telegram-alerts") {
      const { handleTelegramAlertsApi } = await import("./energy-telegram-api.js");
      const response = await handleTelegramAlertsApi(request, segments, context, user, { readJsonBody });
      if (response) return response;
    }
    if (segments[0] === "report-actions") {
      const { handleActionApi } = await import("../report-agent/action-api.js");
      return handleActionApi(request, segments.slice(1), context);
    }
    if (segments[0] === "report-feedback") {
      const { handleReportFeedbackApi } = await import("../report-agent/report-feedback-api.js");
      return handleReportFeedbackApi(request, segments.slice(1), context);
    }
    if (segments[0] === "report-library") {
      const { handleReportLibraryApi } = await import("../report-agent/report-library-api.js");
      return handleReportLibraryApi(request, segments.slice(1), context);
    }
    if (segments[0] === "admin") {
      if (segments[1] === "overview-projections" && segments[2] === "prewarm"
        && segments.length === 3 && request.method === "POST") {
        requireEnergyAdmin(context, user, "read-only");
        const outcomes = await (dependencies.prewarmPublishedOverviewProjections
          ?? DEFAULT_ENERGY_API_DEPENDENCIES.prewarmPublishedOverviewProjections!)({
          metadataStore: context.metadataStore,
          dataGateway: context.dataGateway,
          fileAssetService: context.fileAssetService,
          user,
          workspaceId: context.workspaceId,
        });
        const blocking = outcomes.filter((outcome) => (
          outcome.status === "not_ready" || outcome.status === "failed"
        ));
        console.info("[energyiq] published_overview_release_prewarm", JSON.stringify({
          contract: "energyiq-published-overview-release-prewarm@1",
          actorUserId: user.id,
          workspaceId: context.workspaceId,
          outcome: blocking.length === 0 ? "ready" : "not_ready",
          projects: outcomes,
        }));
        if (blocking.length > 0) {
          return {
            status: 409,
            headers: { "Cache-Control": "private, no-store" },
            body: createErrorResult(
              "CONFLICT",
              "ENERGYIQ_PUBLISHED_OVERVIEW_PREWARM_NOT_READY",
              { outcomes },
            ),
          };
        }
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult({
            contract: "energyiq-published-overview-release-prewarm@1",
            status: "ready",
            outcomes,
          }),
        };
      }
      if (segments[1] === "task-history") {
        const { handleReportTaskHistoryApi } = await import("../report-agent/report-task-history-api.js");
        return handleReportTaskHistoryApi(request, segments.slice(2), context);
      }
      if (segments[1] === "report-agent") {
        const { handleReportApi } = await import("../report-agent/report-api.js");
        return handleReportApi(request, segments.slice(2), context);
      }
      requireEnergyAdmin(context, user);
      if (segments[1] === "audit" && segments.length === 2 && request.method === "GET") {
        return auditHistoryResponse(context.metadataStore, new URL(request.url ?? "/", "http://localhost").searchParams);
      }
      if (segments[1] === "audit" && segments[2] === "verify" && segments.length === 3 && request.method === "GET") {
        const { auditChainVerificationResponse } = await import("./energy-audit-log.js");
        return auditChainVerificationResponse(context.metadataStore);
      }
      const service = new EnergyAdminAccessService(context.metadataStore, context.authService);
      if (segments[1] === "organisations" && segments.length === 2 && request.method === "GET") {
        return { status: 200, body: createSuccessResult({ organisations: service.listOrganisations() }) };
      }
      if (segments[1] === "organisations" && segments.length === 2 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 201,
          body: createSuccessResult(service.createOrganisation({
            actorUserId: user.id,
            name: requireNonEmptyString(body.name, "ENERGYIQ_ORGANISATION_NAME_REQUIRED")
          }))
        };
      }
      if (segments[1] === "organisations" && segments[2] && segments.length === 3 && request.method === "PATCH") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(service.updateOrganisation({
            actorUserId: user.id,
            id: decodeURIComponent(segments[2]),
            name: requireNonEmptyString(body.name, "ENERGYIQ_ORGANISATION_NAME_REQUIRED"),
            // Left out, the Organisation keeps its status: a rename only.
            ...(typeof body.disabled === "boolean" ? { disabled: body.disabled } : {})
          }))
        };
      }
      if (segments[1] === "projects" && segments[2] && segments[3] === "rename"
        && segments.length === 4 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(service.renameProject({
            actorUserId: user.id,
            projectId: decodeURIComponent(segments[2]),
            name: requireNonEmptyString(body.name, "ENERGYIQ_PROJECT_NAME_REQUIRED")
          }))
        };
      }
      if (segments[1] === "projects" && segments[2] && segments[3] === "region"
        && segments.length === 4 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(service.setProjectRegion({
            actorUserId: user.id,
            projectId: decodeURIComponent(segments[2]),
            region: {
              country: body.country as EnergyIqProjectRegion["country"],
              ...(typeof body.state === "string" && body.state.trim() ? { state: body.state } : {})
            }
          }))
        };
      }
      if (segments[1] === "projects" && segments[2] && segments[3] === "move"
        && segments.length === 4 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(await service.moveProject({
            actorUserId: user.id,
            projectId: decodeURIComponent(segments[2]),
            organisationId: requireNonEmptyString(body.organisationId, "ENERGYIQ_ORGANISATION_REQUIRED")
          }))
        };
      }
      if (segments[1] === "device-list" && segments[2] === "extract" && segments.length === 3 && request.method === "POST") {
        if (!request.headers["content-type"]?.includes("multipart/form-data")) {
          throw new Error("ENERGYIQ_DEVICE_LIST_IMAGE_REQUIRED");
        }
        const { file } = await readMultipartUpload(request);
        const devices = await (dependencies.extractDeviceListFromImage ?? extractDeviceListFromImage)({
          content: file.content,
          mimeType: file.mimeType,
        });
        return { status: 200, body: createSuccessResult({ devices }) };
      }
      if (segments[1] === "projects" && segments[2] && segments[3] === "archive"
        && segments.length === 4 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(service.setProjectArchived({
            actorUserId: user.id,
            projectId: decodeURIComponent(segments[2]),
            archived: body.archived !== false
          }))
        };
      }
      if (segments[1] === "projects" && segments[2] && segments[3] === "delete"
        && segments.length === 4 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(await service.deleteProject({
            actorUserId: user.id,
            projectId: decodeURIComponent(segments[2]),
            confirmName: requireNonEmptyString(body.confirmName, "ENERGYIQ_PROJECT_NAME_CONFIRMATION_REQUIRED")
          }))
        };
      }
      if (segments[1] === "organisations" && segments[2] && segments.length === 3 && request.method === "DELETE") {
        return {
          status: 200,
          body: createSuccessResult(service.deleteOrganisation({
            actorUserId: user.id,
            id: decodeURIComponent(segments[2])
          }))
        };
      }
      if (segments[1] === "roles" && segments.length === 2 && request.method === "GET") {
        return { status: 200, body: createSuccessResult({ roles: service.listRoles() }) };
      }
      if (segments[1] === "roles" && segments.length === 2 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const description = optionalString(body.description);
        return {
          status: 201,
          body: createSuccessResult(service.createRole({
            actorUserId: user.id,
            name: requireNonEmptyString(body.name, "ENERGYIQ_ROLE_NAME_REQUIRED"),
            ...(description !== undefined ? { description } : {}),
            permissions: body.permissions
          }))
        };
      }
      if (segments[1] === "roles" && segments[2] && segments.length === 3 && request.method === "PATCH") {
        const body = requireRecord(await readJsonBody(request));
        const description = optionalString(body.description);
        return {
          status: 200,
          body: createSuccessResult(service.updateRole({
            actorUserId: user.id,
            id: decodeURIComponent(segments[2]),
            name: requireNonEmptyString(body.name, "ENERGYIQ_ROLE_NAME_REQUIRED"),
            ...(description !== undefined ? { description } : {}),
            permissions: body.permissions
          }))
        };
      }
      if (segments[1] === "roles" && segments[2] && segments.length === 3 && request.method === "DELETE") {
        return {
          status: 200,
          body: createSuccessResult(service.deleteRole({ actorUserId: user.id, id: decodeURIComponent(segments[2]) }))
        };
      }
      if (segments[1] === "users" && segments.length === 2 && request.method === "GET") {
        return { status: 200, body: createSuccessResult({ users: service.listUsers() }) };
      }
      if (segments[1] === "users" && segments.length === 2 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const displayName = optionalString(body.displayName);
        return {
          status: 201,
          body: createSuccessResult(await service.inviteUser({
            actorUserId: user.id,
            email: requireNonEmptyString(body.email, "ENERGYIQ_USER_EMAIL_REQUIRED"),
            ...(displayName ? { displayName } : {}),
            organisationIds: requireStringArray(body.organisationIds, "ENERGYIQ_USER_ORGANISATIONS_REQUIRED"),
            role: body.role === "admin" ? "admin" : "user",
            ...optionalOrganisationRoles(body)
          }))
        };
      }
      if (segments[1] === "users" && segments[2] && segments.length === 3 && request.method === "PATCH") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult(service.updateUser({
            actorUserId: user.id,
            userId: decodeURIComponent(segments[2]),
            displayName: requireNonEmptyString(body.displayName, "ENERGYIQ_USER_NAME_REQUIRED"),
            organisationIds: requireStringArray(body.organisationIds, "ENERGYIQ_USER_ORGANISATIONS_REQUIRED"),
            role: body.role === "admin" ? "admin" : "user",
            disabled: body.disabled === true,
            ...optionalOrganisationRoles(body)
          }))
        };
      }
      if (segments[1] === "users" && segments[2] && segments[3] === "resend-invitation" && request.method === "POST") {
        return {
          status: 200,
          body: createSuccessResult(await service.resendInvitation({
            actorUserId: user.id,
            userId: decodeURIComponent(segments[2])
          }))
        };
      }
      // PDPA access and erasure requests, handled by a platform administrator on the person's behalf.
      if (segments[1] === "users" && segments[2] && segments[3] === "personal-data" && segments.length === 4) {
        const { erasePersonalData, exportPersonalData } = await import("./energy-personal-data.js");
        const targetUserId = decodeURIComponent(segments[2]);
        if (request.method === "GET") {
          const exported = exportPersonalData(context.metadataStore, targetUserId);
          context.metadataStore.authAuditEvents.append({
            id: randomUUID(),
            event_type: "energyiq.user_personal_data_exported",
            user_id: user.id,
            metadata: { targetUserId }
          });
          return { status: 200, body: createSuccessResult(exported) };
        }
        if (request.method === "DELETE") {
          const body = requireRecord(await readJsonBody(request));
          return {
            status: 200,
            body: createSuccessResult(erasePersonalData({
              metadataStore: context.metadataStore,
              actorUserId: user.id,
              userId: targetUserId,
              confirmEmail: requireNonEmptyString(body.confirmEmail, "ENERGYIQ_USER_EMAIL_REQUIRED")
            }))
          };
        }
      }
      if (segments[1] === "users" && segments[2] && segments[3] === "reset-two-step"
        && segments.length === 4 && request.method === "POST") {
        context.authService.twoStep.adminReset({ actor: user, userId: decodeURIComponent(segments[2]) });
        return { status: 200, body: createSuccessResult({ users: service.listUsers() }) };
      }
    }
    if (segments[0] === "team") {
      if (segments[1] === "activity" && segments.length === 2 && request.method === "GET") {
        return organisationActivityResponse(context.metadataStore, user, context.workspaceId, new URL(request.url ?? "/", "http://localhost").searchParams);
      }
      const team = new EnergyTeamAccessService(context.metadataStore, context.authService);
      const workspaceId = context.workspaceId;
      if (segments.length === 1 && request.method === "GET") {
        return { status: 200, body: createSuccessResult(team.list({ actor: user, workspaceId })) };
      }
      if (segments[1] === "security" && segments.length === 2 && request.method === "GET") {
        return { status: 200, body: createSuccessResult(team.security({ actor: user, workspaceId })) };
      }
      if (segments[1] === "security" && segments.length === 2 && request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        if (typeof body.requireTwoStep !== "boolean") {
          throw new AuthError(400, "BAD_REQUEST", "Choose whether to require two-step verification.");
        }
        return {
          status: 200,
          body: createSuccessResult(team.setSecurity({ actor: user, workspaceId, requireTwoStep: body.requireTwoStep }))
        };
      }
      if (segments[1] === "retention" && segments.length === 2 && request.method === "GET") {
        return { status: 200, body: createSuccessResult(team.retention({ actor: user, workspaceId })) };
      }
      if (segments[1] === "retention" && segments.length === 2 && request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        const months = body.months;
        if (!(months === null || isEnergyIqReadingRetentionMonths(months))) {
          throw new AuthError(400, "BAD_REQUEST", "Choose how long to keep readings: for good, 12 months or 3 months.");
        }
        return { status: 200, body: createSuccessResult(team.setRetention({ actor: user, workspaceId, months })) };
      }
      if (segments[1] === "users" && segments.length === 2 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const displayName = optionalString(body.displayName);
        return {
          status: 201,
          body: createSuccessResult(await team.invite({
            actor: user,
            workspaceId,
            email: requireNonEmptyString(body.email, "ENERGYIQ_USER_EMAIL_REQUIRED"),
            ...(displayName ? { displayName } : {})
          }))
        };
      }
      if (segments[1] === "users" && segments[2] && segments.length === 3 && request.method === "DELETE") {
        return {
          status: 200,
          body: createSuccessResult(team.remove({ actor: user, workspaceId, userId: decodeURIComponent(segments[2]) }))
        };
      }
      if (segments[1] === "users" && segments[2] && segments[3] === "resend-invitation"
        && segments.length === 4 && request.method === "POST") {
        return {
          status: 200,
          body: createSuccessResult(await team.resendInvitation({
            actor: user,
            workspaceId,
            userId: decodeURIComponent(segments[2])
          }))
        };
      }
    }
    if (segments[0] === "access-context" && request.method === "GET") {
      return {
        status: 200,
        body: createSuccessResult(resolveEnergyAccessContext({
          metadataStore: context.metadataStore,
          user,
          requestedWorkspaceId: context.workspaceId
        }))
      };
    }
    if (segments[0] === "projects" && segments[2] === "additional-ai-insights") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const access = requireEnergyProjectAccess(context, user, projectId);
      const governance = context.metadataStore.energyIq.insightMethodGovernance;
      if (segments[3] === "evaluations") {
        requireEnergyAdminProject(context, user, projectId);
        const evaluationWorkflow = context.additionalAiInsightsEvaluationWorkflow;
        if (!evaluationWorkflow) throw new Error("ENERGYIQ_ADDITIONAL_EVALUATION_WORKFLOW_REQUIRED");
        if (segments.length === 4 && request.method === "GET") {
          return {
            status: 200,
            body: createSuccessResult({
              evaluations: context.metadataStore.energyIq.additionalInsightEvaluations.listEvaluations({
                expectedWorkspaceId: access.activeWorkspaceId,
                expectedProjectId: projectId,
              }).map(toAdditionalEvaluationSummary),
            }),
          };
        }
        if (segments.length === 4 && request.method === "POST") {
          const body = requireRecord(await readJsonBody(request));
          const project = context.metadataStore.energyIq.getProject(projectId);
          const baseIdentity = await context.overviewAiWorkflow.resolveCurrentIdentity({
            projectId,
            scopeId: optionalString(body.scopeId) ?? project.root_scope_id,
            user,
            pin: requireAdditionalEvaluationPin(body),
          });
          const evaluation = await evaluationWorkflow.executePassAt3({
            baseIdentity,
            user,
            idempotencyKey: requireNonEmptyString(
              body.idempotencyKey,
              "ENERGYIQ_ADDITIONAL_EVALUATION_IDEMPOTENCY_KEY_REQUIRED",
            ),
          });
          return { status: 202, body: createSuccessResult(toAdditionalEvaluationSummary(evaluation)) };
        }
        if (segments.length >= 5) {
          const evaluationId = decodeURIComponent(segments[4] ?? "");
          if (segments.length === 5 && request.method === "GET") {
            const evaluation = context.metadataStore.energyIq.additionalInsightEvaluations.getEvaluation({
              evaluationId,
              expectedWorkspaceId: access.activeWorkspaceId,
              expectedProjectId: projectId,
            });
            return { status: 200, body: createSuccessResult(toAdditionalEvaluationSummary(evaluation)) };
          }
          if (segments.length === 6 && segments[5] === "review-pack" && request.method === "GET") {
            const evaluation = context.metadataStore.energyIq.additionalInsightEvaluations.getEvaluation({
              evaluationId,
              expectedWorkspaceId: access.activeWorkspaceId,
              expectedProjectId: projectId,
            });
            return {
              status: 200,
              body: createSuccessResult({
                evaluationId,
                status: evaluation.status,
                revision: evaluation.reviewPack.revision,
                entries: evaluation.reviewPack.entries,
              }),
            };
          }
          if (segments.length === 7 && segments[5] === "reviews" && request.method === "PUT") {
            const body = requireRecord(await readJsonBody(request));
            const evaluation = context.metadataStore.energyIq.additionalInsightEvaluations.recordHumanReview({
              evaluationId,
              expectedWorkspaceId: access.activeWorkspaceId,
              expectedProjectId: projectId,
              reviewToken: decodeURIComponent(segments[6] ?? ""),
              actorId: user.id,
              scores: requireAdditionalEvaluationScores(body.scores),
              contentUsefulness: requireAdditionalEvaluationContentUsefulness(body.contentUsefulness),
              expectedRevision: requireNonNegativeInteger(
                body.expectedRevision,
                "ENERGYIQ_ADDITIONAL_EVALUATION_REVIEW_REVISION_REQUIRED",
              ),
            });
            return { status: 200, body: createSuccessResult(toAdditionalEvaluationSummary(evaluation)) };
          }
          if (segments.length === 6 && segments[5] === "approve" && request.method === "POST") {
            const body = requireRecord(await readJsonBody(request));
            const evaluation = context.metadataStore.energyIq.additionalInsightEvaluations.approveEvaluationCandidate({
              evaluationId,
              expectedWorkspaceId: access.activeWorkspaceId,
              expectedProjectId: projectId,
              reviewToken: requireNonEmptyString(
                body.reviewToken,
                "ENERGYIQ_ADDITIONAL_EVALUATION_REVIEW_TOKEN_REQUIRED",
              ),
              actorId: user.id,
              expectedRevision: requireNonNegativeInteger(
                body.expectedRevision,
                "ENERGYIQ_ADDITIONAL_EVALUATION_APPROVAL_REVISION_REQUIRED",
              ),
            });
            return { status: 200, body: createSuccessResult(toAdditionalEvaluationSummary(evaluation)) };
          }
          if (segments.length === 6 && segments[5] === "publish" && request.method === "POST") {
            const body = requireRecord(await readJsonBody(request));
            const existing = context.metadataStore.energyIq.additionalInsightEvaluations.getEvaluation({
              evaluationId,
              expectedWorkspaceId: access.activeWorkspaceId,
              expectedProjectId: projectId,
            });
            const baseIdentity = await context.overviewAiWorkflow.resolveCurrentIdentity({
              projectId,
              scopeId: existing.target.scopeId,
              user,
            });
            const evaluation = await evaluationWorkflow.publishApprovedCandidate({
              baseIdentity,
              evaluationId,
              user,
              expectedRevision: requireNonNegativeInteger(
                body.expectedRevision,
                "ENERGYIQ_ADDITIONAL_EVALUATION_PUBLICATION_REVISION_REQUIRED",
              ),
            });
            return { status: 200, body: createSuccessResult(toAdditionalEvaluationSummary(evaluation)) };
          }
        }
      }
      if (segments[3] === "transitions") {
        requireEnergyAdminProject(context, user, projectId);
        const evaluationWorkflow = context.additionalAiInsightsEvaluationWorkflow;
        if (!evaluationWorkflow) throw new Error("ENERGYIQ_ADDITIONAL_EVALUATION_WORKFLOW_REQUIRED");
        if (segments.length === 4 && request.method === "GET") {
          return {
            status: 200,
            body: createSuccessResult({
              transitions: context.metadataStore.energyIq.additionalInsightEvaluations.listTransitions({
                expectedWorkspaceId: access.activeWorkspaceId,
                expectedProjectId: projectId,
              }).map(toAdditionalTransitionSummary),
            }),
          };
        }
        if (segments.length === 4 && request.method === "POST") {
          const body = requireRecord(await readJsonBody(request));
          const project = context.metadataStore.energyIq.getProject(projectId);
          const baseIdentity = await context.overviewAiWorkflow.resolveCurrentIdentity({
            projectId,
            scopeId: optionalString(body.scopeId) ?? project.root_scope_id,
            user,
            pin: requireAdditionalEvaluationPin(body),
          });
          const transition = await evaluationWorkflow.executeTransition({
            baseIdentity,
            user,
            idempotencyKey: requireNonEmptyString(
              body.idempotencyKey,
              "ENERGYIQ_ADDITIONAL_TRANSITION_IDEMPOTENCY_KEY_REQUIRED",
            ),
            previousEvaluationId: requireNonEmptyString(
              body.previousEvaluationId,
              "ENERGYIQ_ADDITIONAL_TRANSITION_PREVIOUS_EVALUATION_REQUIRED",
            ),
            previousAttemptId: requireNonEmptyString(
              body.previousAttemptId,
              "ENERGYIQ_ADDITIONAL_TRANSITION_PREVIOUS_ATTEMPT_REQUIRED",
            ),
          });
          return { status: 202, body: createSuccessResult(toAdditionalTransitionSummary(transition)) };
        }
        if (segments.length === 5 && request.method === "GET") {
          const transition = context.metadataStore.energyIq.additionalInsightEvaluations.getTransition({
            transitionId: decodeURIComponent(segments[4] ?? ""),
            expectedWorkspaceId: access.activeWorkspaceId,
            expectedProjectId: projectId,
          });
          return { status: 200, body: createSuccessResult(toAdditionalTransitionSummary(transition)) };
        }
      }
      if (segments[3] === "method-proposals") {
        if (segments.length === 4 && request.method === "GET") {
          requireEnergyAdminProject(context, user, projectId);
          return {
            status: 200,
            body: createSuccessResult({
              proposals: governance.listProposals({
                workspaceId: access.activeWorkspaceId,
                projectId,
              }),
            }),
          };
        }
        if (segments.length === 6 && request.method === "POST") {
          const proposalId = decodeURIComponent(segments[4] ?? "");
          const action = segments[5];
          const body = requireRecord(await readJsonBody(request));
          const expectedRevision = requireNonNegativeInteger(
            body.expectedRevision,
            "ENERGYIQ_INSIGHT_METHOD_PROPOSAL_REVISION_REQUIRED",
          );
          const proposal = governance.getProposal({
            workspaceId: access.activeWorkspaceId,
            projectId,
            proposalId,
          });
          if (action === "submit") {
            if (proposal.createdBy !== user.id && access.role !== "admin") {
              throw new AuthError(403, "FORBIDDEN", "ENERGYIQ_INSIGHT_METHOD_PROPOSAL_FORBIDDEN");
            }
            return {
              status: 200,
              body: createSuccessResult(transitionInsightMethodProposal(() => governance.submitProposal({
                workspaceId: access.activeWorkspaceId,
                projectId,
                proposalId,
                actorId: user.id,
                expectedRevision,
              }))),
            };
          }
          if (action === "approve" || action === "publish") {
            requireEnergyAdminProject(context, user, projectId);
            const transition = action === "approve"
              ? () => governance.approveProposal({
                  workspaceId: access.activeWorkspaceId,
                  projectId,
                  proposalId,
                  actorId: user.id,
                  expectedRevision,
                })
              : () => governance.publishProposal({
                  workspaceId: access.activeWorkspaceId,
                  projectId,
                  proposalId,
                  actorId: user.id,
                  expectedRevision,
                });
            return { status: 200, body: createSuccessResult(transitionInsightMethodProposal(transition)) };
          }
        }
      }
      if (segments.length === 7 && segments[4] === "findings") {
        const artifactId = decodeURIComponent(segments[3] ?? "");
        const findingId = decodeURIComponent(segments[5] ?? "");
        if (segments[6] === "comments") {
          requireEnergyAdminProject(context, user, projectId);
          if (request.method === "GET") {
            return {
              status: 200,
              headers: { "Cache-Control": "private, no-store" },
              body: createSuccessResult({
                comments: governance.listFindingComments({
                  expectedWorkspaceId: access.activeWorkspaceId,
                  expectedProjectId: projectId,
                  artifactId,
                  findingId,
                }),
              }),
            };
          }
          if (request.method === "POST") {
            const body = requireRecord(await readJsonBody(request));
            return {
              status: 201,
              body: createSuccessResult(governance.appendFindingComment({
                expectedWorkspaceId: access.activeWorkspaceId,
                expectedProjectId: projectId,
                artifactId,
                findingId,
                actorId: user.id,
                idempotencyKey: requireNonEmptyString(
                  body.idempotencyKey,
                  "ENERGYIQ_ADDITIONAL_COMMENT_IDEMPOTENCY_KEY_REQUIRED",
                ),
                text: requireNonEmptyString(body.text, "ENERGYIQ_ADDITIONAL_COMMENT_TEXT_REQUIRED"),
              })),
            };
          }
        }
        if (segments[6] === "feedback") {
          if (request.method === "GET") {
            return {
              status: 200,
              body: createSuccessResult(governance.findVisibleFeedback({
                workspaceId: access.activeWorkspaceId,
                projectId,
                artifactId,
                findingId,
                actorId: user.id,
              }) ?? null),
            };
          }
          if (request.method === "PUT") {
            const body = requireRecord(await readJsonBody(request));
            if (body.rating !== "useful" && body.rating !== "not-useful") {
              throw new Error("ENERGYIQ_ADDITIONAL_FEEDBACK_RATING_INVALID");
            }
            return {
              status: 200,
              body: createSuccessResult(governance.recordFeedback({
                expectedWorkspaceId: access.activeWorkspaceId,
                expectedProjectId: projectId,
                artifactId,
                findingId,
                actorId: user.id,
                rating: body.rating,
                expectedRevision: requireNonNegativeInteger(
                  body.expectedRevision,
                  "ENERGYIQ_ADDITIONAL_FEEDBACK_REVISION_REQUIRED",
                ),
              })),
            };
          }
        }
        if (segments[6] === "method-proposals" && request.method === "POST") {
          const body = requireRecord(await readJsonBody(request));
          return {
            status: 201,
            body: createSuccessResult(governance.createProposal({
              expectedWorkspaceId: access.activeWorkspaceId,
              expectedProjectId: projectId,
              artifactId,
              findingId,
              actorId: user.id,
              idempotencyKey: requireNonEmptyString(
                body.idempotencyKey,
                "ENERGYIQ_INSIGHT_METHOD_PROPOSAL_IDEMPOTENCY_KEY_REQUIRED",
              ),
              title: requireNonEmptyString(body.title, "ENERGYIQ_INSIGHT_METHOD_PROPOSAL_TITLE_REQUIRED"),
              guidance: requireNonEmptyString(body.guidance, "ENERGYIQ_INSIGHT_METHOD_PROPOSAL_GUIDANCE_REQUIRED"),
            })),
          };
        }
      }
      return {
        status: 404,
        body: createErrorResult("RESOURCE_NOT_FOUND", "Additional Insight governance endpoint not found."),
      };
    }
    if (segments[0] === "projects" && segments[2] === "overview-ai-artifact") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const access = requireEnergyProjectAccess(context, user, projectId);
      const project = context.metadataStore.energyIq.getProject(projectId);
      const rendererKey = resolveProjectOverviewProfile(context.metadataStore, projectId)?.rendererKey ?? null;
      const projectAdapter = findProjectOverviewAiAdapter(
        context.projectOverviewAiAdapters,
        rendererKey,
        projectId,
      );
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const scopeId = requestUrl.searchParams.get("scopeId") ?? project.root_scope_id;
      const pinParts = {
        from: requestUrl.searchParams.get("from"),
        to: requestUrl.searchParams.get("to"),
        dataSnapshotId: requestUrl.searchParams.get("dataSnapshotId"),
        projectReleaseId: requestUrl.searchParams.get("projectReleaseId"),
      };
      const suppliedPinParts = Object.values(pinParts).filter((value) => value?.trim()).length;
      if (suppliedPinParts > 0 && suppliedPinParts < 4) {
        throw new Error("ENERGYIQ_OVERVIEW_AI_ARTIFACT_PIN_INCOMPLETE");
      }
      const htmlSlotsRead = segments.length === 4
        && segments[3] === "html-slots"
        && request.method === "GET";
      const htmlSlotsGeneration = segments.length === 5
        && segments[3] === "html-slots"
        && segments[4] === "ensure"
        && request.method === "POST";
      if (htmlSlotsRead || htmlSlotsGeneration) {
        if (rendererKey !== "preschool-overview" || !context.preschoolHtmlAiSlotWorkflow) {
          throw new Error("ENERGYIQ_PRESCHOOL_HTML_AI_SLOT_SERVER_WORKFLOW_REQUIRED");
        }
        if (htmlSlotsGeneration) requireEnergyAdminProject(context, user, projectId);
        const requestedSlotId = htmlSlotsGeneration
          ? resolvePreschoolHtmlAiSlotId(requestUrl.searchParams.get("slotId"))
          : undefined;
        const pin = suppliedPinParts === 4
          ? {
              from: pinParts.from!,
              to: pinParts.to!,
              dataSnapshotId: pinParts.dataSnapshotId!,
              projectReleaseId: pinParts.projectReleaseId!,
            }
          : undefined;
        const identity = htmlSlotsRead && pin
          ? await context.preschoolHtmlAiSlotWorkflow.resolveReadIdentity({ projectId, scopeId, user, pin })
          : await context.preschoolHtmlAiSlotWorkflow.resolveCurrentIdentity({
              projectId,
              scopeId,
              user,
              ...(pin ? { pin } : {}),
            });
        if (htmlSlotsRead) {
          return {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
            body: createSuccessResult(await context.preschoolHtmlAiSlotWorkflow.read({ identity, user })),
          };
        }
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(await context.preschoolHtmlAiSlotWorkflow.execute({
            identity,
            user,
            ...(requestedSlotId ? { slotId: requestedSlotId } : {}),
          })),
        };
      }
      const generationAction = segments.length === 4
        && request.method === "POST"
        && (segments[3] === "ensure" || segments[3] === "retry");
      const additionalRegenerate = segments.length === 5
        && segments[3] === "additional"
        && segments[4] === "regenerate"
        && request.method === "POST";
      if (generationAction || additionalRegenerate) requireEnergyAdminProject(context, user, projectId);
      const pin = suppliedPinParts === 4
        ? {
            from: pinParts.from!,
            to: pinParts.to!,
            dataSnapshotId: pinParts.dataSnapshotId!,
            projectReleaseId: pinParts.projectReleaseId!,
          }
        : undefined;
      if (projectAdapter) {
        const identity = await projectAdapter.resolveIdentity({
          projectId,
          scopeId,
          user,
          request: pin ? { kind: "pinned", pin } : { kind: "current" },
        });
        if (identity.workspaceId !== access.activeWorkspaceId
          || identity.workspaceId !== project.workspace_id
          || identity.projectId !== project.id
          || identity.scopeId !== scopeId
          || identity.rendererKey !== rendererKey
          || identity.rendererKey !== projectAdapter.rendererKey
          || (pin && (identity.dataSnapshotId !== pin.dataSnapshotId
            || identity.projectReleaseId !== pin.projectReleaseId))) {
          throw new Error("ENERGYIQ_PROJECT_OVERVIEW_AI_IDENTITY_MISMATCH");
        }
        if (segments.length === 3 && request.method === "GET") {
          const readModel = await projectAdapter.readExact({ identity, user });
          if (readModel && !projectOverviewAiReadModelMatchesIdentity(readModel, identity)) {
            throw new Error("ENERGYIQ_PROJECT_OVERVIEW_AI_READ_MODEL_IDENTITY_MISMATCH");
          }
          return {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
            body: createSuccessResult(readModel ?? {
              status: "missing",
              rendererKey: projectAdapter.rendererKey,
              dataSnapshotId: identity.dataSnapshotId,
              projectReleaseId: identity.projectReleaseId,
            }),
          };
        }
        if (segments.length === 4 && segments[3] === "ensure" && request.method === "POST") {
          const generated = await projectAdapter.generateMissing({ identity, user });
          if (!projectOverviewAiReadModelMatchesIdentity(generated, identity)) {
            throw new Error("ENERGYIQ_PROJECT_OVERVIEW_AI_READ_MODEL_IDENTITY_MISMATCH");
          }
          return {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
            body: createSuccessResult(generated),
          };
        }
        if (segments.length === 4 && segments[3] === "retry" && request.method === "POST") {
          const body = requireRecord(await readJsonBody(request));
          const retryTarget = optionalString(body.targetId);
          const generated = await projectAdapter.generateMissing({
            identity,
            user,
            ...(retryTarget ? { retryTarget } : {}),
          });
          if (!projectOverviewAiReadModelMatchesIdentity(generated, identity)) {
            throw new Error("ENERGYIQ_PROJECT_OVERVIEW_AI_READ_MODEL_IDENTITY_MISMATCH");
          }
          return {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
            body: createSuccessResult(generated),
          };
        }
      }
      if (!context.overviewAiWorkflow) throw new Error("ENERGYIQ_OVERVIEW_AI_SERVER_WORKFLOW_REQUIRED");
      const exactRead = segments.length === 3 && request.method === "GET" && pin;
      const identity = exactRead && typeof context.overviewAiWorkflow.resolveReadIdentity === "function"
        ? await context.overviewAiWorkflow.resolveReadIdentity({ projectId, scopeId, user, pin: exactRead })
        : await context.overviewAiWorkflow.resolveCurrentIdentity({
            projectId,
            scopeId,
            user,
            ...(pin ? { pin } : {}),
          });
      if (segments.length === 3 && request.method === "GET") {
        const supportsAggregateRead = typeof context.overviewAiWorkflow.read === "function";
        const readModel = supportsAggregateRead
          ? await context.overviewAiWorkflow.read({ identity, user })
          : null;
        const autonomousArtifact = supportsAggregateRead
          ? null
          : context.metadataStore.energyIq.overviewAiArtifacts.find(identity);
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(readModel
            ? toPreschoolOverviewAiReadModelDto(readModel)
            : autonomousArtifact
              ? toOverviewAiArtifactDto(autonomousArtifact)
            : {
                status: "missing",
                dataSnapshotId: identity.dataSnapshotId,
                projectReleaseId: identity.projectReleaseId,
              }),
        };
      }
      if (segments.length === 4 && segments[3] === "ensure" && request.method === "POST") {
        const readModel = await context.overviewAiWorkflow.execute({ identity, user, retry: false });
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(toOverviewAiWorkflowDto(readModel)),
        };
      }
      if (additionalRegenerate) {
        if (!context.additionalAiInsightsWorkflow) {
          throw new Error("ENERGYIQ_ADDITIONAL_AI_SERVER_WORKFLOW_REQUIRED");
        }
        const artifact = await context.additionalAiInsightsWorkflow.execute({
          baseIdentity: identity,
          user,
        });
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(toOverviewAiArtifactDto(artifact)),
        };
      }
      if (segments.length === 4 && segments[3] === "retry" && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const requestedRetryTarget = optionalString(body.targetId);
        if (requestedRetryTarget
          && requestedRetryTarget !== "executive-synthesis"
          && !isPreschoolSectionId(requestedRetryTarget)) {
          throw new Error("PRESCHOOL_OVERVIEW_AI_RETRY_TARGET_INVALID");
        }
        const retryTarget = requestedRetryTarget as PreschoolOverviewAiRetryTarget | undefined;
        const readModel = await context.overviewAiWorkflow.execute({
          identity,
          user,
          retry: true,
          ...(retryTarget ? { retryTarget } : {}),
        });
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(toOverviewAiWorkflowDto(readModel)),
        };
      }
      if (segments.length === 4
        && (segments[3] === "claim" || segments[3] === "complete" || segments[3] === "fail")
        && request.method === "POST") {
        throw new AuthError(403, "FORBIDDEN", "Overview AI Artifact browser orchestration is forbidden.");
      }
    }
    if (segments[0] === "projects"
      && segments.length === 4
      && segments[2] === "analysis-context-package"
      && segments[3] === "prewarm"
      && request.method === "POST") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const prewarm = await prewarmConfiguredAnalysisContext({
        context,
        dependencies,
        user,
        projectId,
        trigger: "admin",
      });
      if (prewarm.status === "not_ready") {
        return {
          status: 409,
          headers: { "Cache-Control": "private, no-store" },
          body: createErrorResult("CONFLICT", prewarm.reason, { attempt: prewarm.attempt }),
        };
      }
      return {
        status: prewarm.status === "materialized" ? 201 : 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(toAnalysisContextPrewarmReadModel(prewarm)),
      };
    }
    if (segments[0] === "projects"
      && segments.length === 3
      && segments[2] === "overview-admin-state"
      && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const service = createProjectOverviewAdminReadinessService({
        metadataStore: context.metadataStore,
        ...(context.overviewAiWorkflow ? { overviewAiWorkflow: context.overviewAiWorkflow } : {}),
        projectOverviewAiAdapters: context.projectOverviewAiAdapters,
      });
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(await service.readProjectOverviewAdminState({ projectId, user })),
      };
    }
    if (segments[0] === "projects"
      && segments.length === 3
      && segments[2] === "harness-configuration"
      && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const reader = createProjectHarnessConfigurationReader({
        metadataStore: context.metadataStore,
        user,
        workspaceId: context.workspaceId,
      });
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(reader.readProjectHarnessConfiguration(projectId)),
      };
    }
    if (segments[0] === "projects"
      && (segments.length === 3 || segments.length === 5)
      && segments[2] === "ai-operations"
      && (segments.length === 3 || segments[3] === "runs")
      && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const runId = segments.length === 5 ? decodeURIComponent(segments[4] ?? "") : undefined;
      requireEnergyAdminProject(context, user, projectId);
      const reader = createProjectAiOperationsReader({
        metadataStore: context.metadataStore,
        user,
        workspaceId: context.workspaceId,
      });
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const requestedLimit = requestUrl.searchParams.get("limit");
      const cursor = requestUrl.searchParams.get("cursor") ?? undefined;
      const actorId = requestUrl.searchParams.get("actorId") ?? undefined;
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(reader.readProjectAiOperations(projectId, {
          ...(runId ? { runId, ...(actorId ? { actorId } : {}) } : {}),
          ...(requestedLimit !== null ? { limit: Number(requestedLimit) } : {}),
          ...(cursor ? { cursor } : {}),
        })),
      };
    }
    if (segments[0] === "projects"
      && segments.length === 5
      && segments[2] === "overview-admin-state"
      && segments[3] === "actions"
      && segments[4] === "generate-missing"
      && request.method === "POST") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const service = createProjectOverviewAdminReadinessService({
        metadataStore: context.metadataStore,
        overviewAiWorkflow: context.overviewAiWorkflow,
        overviewAiExecutor: context.overviewAiWorkflow,
        projectOverviewAiAdapters: context.projectOverviewAiAdapters,
        ...(context.additionalAiInsightsWorkflow
          ? { additionalAiInsightsWorkflow: context.additionalAiInsightsWorkflow }
          : {}),
      });
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(await service.requestProjectOverviewAdminAction({
          projectId,
          user,
          action: "generate-missing",
        })),
      };
    }
    if (segments[0] === "projects" && segments.length === 1 && request.method === "POST") {
      const access = requireEnergyAdmin(context, user);
      const body = requireRecord(await readJsonBody(request));
      const name = requireNonEmptyString(body.name, "ENERGYIQ_PROJECT_NAME_REQUIRED");
      const timezone = optionalString(body.timezone) ?? "Asia/Singapore";
      const region = parseProjectRegion(body.region);
      const projectId = optionalString(body.id) ?? `energy-project-${randomUUID().slice(0, 8)}`;
      context.metadataStore.energyIq.upsertProject({
        id: projectId,
        workspace_id: access.activeWorkspaceId,
        name,
        status: "draft",
        timezone,
        root_scope_id: `${projectId}-project`
      });
      const project = region
        ? context.metadataStore.energyIq.setProjectRegion(projectId, region)
        : context.metadataStore.energyIq.getProject(projectId);
      context.metadataStore.energyIq.upsertProjectAccess({
        project_id: projectId,
        user_id: user.id,
        role: "editor"
      });
      const draft = context.metadataStore.energyIq.projectSetup.getDraft({
        project_id: projectId,
        user_id: user.id
      });
      return {
        status: 201,
        body: createSuccessResult({ project, draft })
      };
    }
    if (segments[0] === "projects" && segments[2] === "live-connection") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireProjectArea(context, user, projectId, ["live_connection"], "write");
      const scheduler = (dependencies.liveConnectionScheduler
        ?? DEFAULT_ENERGY_API_DEPENDENCIES.liveConnectionScheduler!)();
      const live: LiveConnectionDependencies = {
        metadataStore: context.metadataStore,
        createClient: dependencies.createTuyaClient ?? DEFAULT_ENERGY_API_DEPENDENCIES.createTuyaClient!,
        ...(dependencies.createTuyaEnvironmentClient ? { createEnvironmentClient: dependencies.createTuyaEnvironmentClient } : {}),
        isSyncRunning: (candidate) => scheduler?.isRunning(candidate) ?? false,
      };
      const respond = (body: unknown, status = 200): ConfigApiResponse => ({
        status,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(body),
      });
      const action = segments[3];
      if (segments.length === 3 && request.method === "GET") {
        return respond({ connection: readLiveConnection(live, projectId) });
      }
      if (segments.length === 3 && request.method === "DELETE") {
        return respond({ connection: disconnectLiveConnection(live, projectId) });
      }
      if (segments.length === 4 && action === "account" && request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        return respond(await saveLiveConnectionAccount(live, {
          projectId,
          user,
          accessId: body.accessId,
          accessSecret: body.accessSecret,
          takeOver: body.takeOver,
        }));
      }
      if (segments.length === 4 && action === "devices" && request.method === "GET") {
        return respond({ devices: await listLiveConnectionDevices(live, projectId) });
      }
      if (segments.length === 4 && action === "matches" && request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        return respond({ connection: await saveLiveConnectionMatches(live, { projectId, user, matches: body.matches }) });
      }
      if (segments.length === 4 && action === "check" && request.method === "POST") {
        const check = await checkLiveConnection(live, projectId);
        return respond({ check, connection: readLiveConnection(live, projectId) });
      }
      if (segments.length === 4 && action === "schedule" && request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        return respond({
          connection: saveLiveConnectionSchedule(live, {
            projectId,
            user,
            enabled: body.enabled,
            localHour: body.localHour,
          }),
        });
      }
      // Start a site from its Tuya devices: their recent readings become the site's first readings file.
      if (segments.length === 4 && action === "starter" && request.method === "POST") {
        requireProjectArea(context, user, projectId, ["facility"], "write");
        const body = requireRecord(await readJsonBody(request));
        const starter = await buildLiveConnectionStarter(live, {
          projectId,
          deviceRefs: body.deviceRefs,
          days: body.days,
          ...(body.labels === undefined ? {} : { labels: body.labels }),
        });
        const project = context.metadataStore.energyIq.getProject(projectId);
        const { batch } = await createReadingsImportBatch(context, project, user, {
          filename: starter.filename,
          content: starter.content,
          mimeType: "application/json",
          kind: "tuya",
        });
        return respond({ batch: toEnergyImportBatchDto(batch), devices: starter.devices }, 201);
      }
      // Check the site's own device list (name and Tuya device ID per meter) before starting the site from it.
      if (segments.length === 4 && action === "device-list" && request.method === "POST") {
        requireProjectArea(context, user, projectId, ["facility"], "write");
        const body = requireRecord(await readJsonBody(request));
        return respond(await resolveLiveConnectionDeviceList(live, { projectId, rows: body.rows }));
      }
      // Add meters to a site that already has them: devices in the Tuya project no meter here reads yet, then add some.
      if (segments.length === 4 && action === "new-devices" && request.method === "GET") {
        requireProjectArea(context, user, projectId, ["facility"], "write");
        return respond(await listLiveConnectionNewDevices(live, { projectId, userId: user.id }));
      }
      if (segments.length === 4 && action === "new-meters" && request.method === "POST") {
        requireProjectArea(context, user, projectId, ["facility"], "write");
        // Adding meters makes the setup live, which only an administrator may do; check before anything changes.
        requireEnergyAdminProject(context, user, projectId);
        const body = requireRecord(await readJsonBody(request));
        const project = context.metadataStore.energyIq.getProject(projectId);
        return respond(await addLiveConnectionMeters(live, {
          projectId,
          user,
          meters: body.meters,
          pipeline: {
            blockingReasons: async (document) => (await createProjectDataReadiness(context, projectId, document)).blockingReasons,
            registerReadings: async (file) => (await createReadingsImportBatch(context, project, user, {
              ...file,
              mimeType: "application/json",
              kind: "tuya",
            })).batch,
            materialize: async (batchId, sourceSha256) => {
              await materializeAgentProjectSource(context, projectId, batchId, dependencies, sourceSha256);
            },
            applyChanges: async () => {
              await applyProjectChangesNow(context, projectId, dependencies);
            },
          },
        }), 201);
      }
      if (segments.length === 4 && action === "sync" && request.method === "POST") {
        requireSyncable(live, projectId);
        if (!scheduler) throw new Error("ENERGYIQ_LIVE_SYNC_UNAVAILABLE");
        const queued = scheduler.requestSync(projectId);
        return respond({ sync: queued, connection: readLiveConnection(live, projectId) }, 202);
      }
      throw new Error("ENERGYIQ_LIVE_CONNECTION_ROUTE_NOT_FOUND");
    }
    if (segments[0] === "projects" && segments[2] === "imports") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireProjectArea(context, user, projectId, ["facility"], "write");
      const project = context.metadataStore.energyIq.getProject(projectId);
      if (segments.length === 5 && segments[4] === "materialize" && request.method === "POST") {
        const batchId = decodeURIComponent(segments[3] ?? "");
        return await materializeAgentProjectSource(context, projectId, batchId, dependencies);
      }
      if (segments.length === 3 && request.method === "GET") {
        return await withEnergyProjectPublicationReadLock({
          metadataStore: context.metadataStore,
          workspaceId: project.workspace_id,
          projectId,
        }, async () => {
          const batches = context.metadataStore.energyIq.listImportBatches(projectId);
          const draft = context.metadataStore.energyIq.projectSetup.getDraft({
            project_id: projectId,
            user_id: user.id,
          });
          const snapshot = context.metadataStore.energyIq.findCurrentDataSnapshot(projectId);
          return {
            status: 200,
            body: createSuccessResult({
              batches: batches.map(toEnergyImportBatchDto),
              ...(snapshot ? { dataSnapshot: toEnergyDataSnapshotDto(snapshot) } : {}),
              readiness: await createProjectDataReadiness(context, projectId, draft.document),
            }),
          };
        });
      }
      if (segments.length === 5 && segments[3] === "tuya" && segments[4] === "status"
        && request.method === "GET") {
        const connector = (dependencies.resolveTuyaProjectConnector
          ?? DEFAULT_ENERGY_API_DEPENDENCIES.resolveTuyaProjectConnector!)({
          metadataStore: context.metadataStore,
          projectId,
        });
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(await createTuyaSyncStatus(context, connector)),
        };
      }
      if (segments.length === 5 && segments[3] === "tuya" && segments[4] === "sync"
        && request.method === "POST") {
        const connector = (dependencies.resolveTuyaProjectConnector
          ?? DEFAULT_ENERGY_API_DEPENDENCIES.resolveTuyaProjectConnector!)({
          metadataStore: context.metadataStore,
          projectId,
        });
        const body = requireRecord(await readJsonBody(request));
        const state = context.metadataStore.energyIq.sourceSync.findState({
          project_id: projectId,
          source_kind: "tuya",
        });
        const hasExplicitWindow = body.startTime !== undefined || body.endTime !== undefined;
        const window = hasExplicitWindow
          ? {
            startTime: requireTuyaEpochMilliseconds(body.startTime, "ENERGYIQ_TUYA_START_TIME_REQUIRED"),
            endTime: requireTuyaEpochMilliseconds(body.endTime, "ENERGYIQ_TUYA_END_TIME_REQUIRED"),
          }
          : manualTuyaSyncWindow(state?.watermark_ms);
        if (!window) {
          return {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
            body: createSuccessResult({ upToDate: true, sync: await createTuyaSyncStatus(context, connector) }),
          };
        }
        if (window.endTime <= window.startTime) throw new Error("ENERGYIQ_TUYA_TIME_WINDOW_INVALID");
        const trigger = body.trigger === "backfill" ? "backfill" : hasExplicitWindow ? "manual" : "scheduled";
        let overviewProjection: Awaited<ReturnType<typeof materializeCurrentProjectOverviewProjection>>
          | undefined;
        let analysisContextPrewarm: Awaited<ReturnType<typeof prewarmProjectAnalysisContextPackage>>
          | undefined;
        const synced = await createEnergyTuyaSyncRunner({
          context,
          syncTuyaEnergyReadings: dependencies.syncTuyaEnergyReadings
            ?? DEFAULT_ENERGY_API_DEPENDENCIES.syncTuyaEnergyReadings!,
          afterMaterialization: async (_materialized, beforePublish) => {
            overviewProjection = await materializeConfiguredCurrentOverview({
              context,
              dependencies,
              user,
              projectId,
              beforePublish,
            });
            return overviewProjection
              ? { projectionRef: overviewProjection.contextPackage.projectionRef }
              : undefined;
          },
        }).run({
          connector,
          actorUserId: user.id,
          trigger,
          window,
        });
        if (!synced.duplicate) {
          analysisContextPrewarm = await prewarmConfiguredAnalysisContext({
            context,
            dependencies,
            user,
            projectId,
            trigger: "tuya",
          });
        }
        return {
          status: synced.duplicate ? 200 : 201,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult({
            run: toEnergySourceSyncRunDto(synced.run),
            batch: toEnergyImportBatchDto(synced.batch),
            dataSnapshot: toEnergyDataSnapshotDto(synced.snapshot),
            readiness: await createProjectDataReadiness(context, projectId, {
              ...connector.publishedDocument,
              source_manifest: createEnergyIqSourceManifest(synced.activeSourceSha256, true),
            }),
            duplicate: synced.duplicate,
            materializationDuplicate: synced.materializationDuplicate,
            ...(overviewProjection ? {
              overviewProjection: {
                changed: overviewProjection.changed,
                identity: overviewProjection.contextPackage.identity,
                evidenceRefs: overviewProjection.contextPackage.evidenceRefs,
              },
            } : {}),
            ...(analysisContextPrewarm ? {
              analysisContextPrewarm: toAnalysisContextPrewarmReadModel(analysisContextPrewarm),
            } : {}),
          }),
        };
      }
      if (segments.length === 4 && segments[3] === "tuya" && request.method === "POST") {
        const connector = (dependencies.resolveTuyaProjectConnector
          ?? DEFAULT_ENERGY_API_DEPENDENCIES.resolveTuyaProjectConnector!)({
          metadataStore: context.metadataStore,
          projectId,
        });
        const body = requireRecord(await readJsonBody(request));
        if (body.devices !== undefined) {
          throw new Error("ENERGYIQ_TUYA_DEVICE_BINDINGS_SERVER_MANAGED");
        }
        const startTime = requireTuyaEpochMilliseconds(body.startTime, "ENERGYIQ_TUYA_START_TIME_REQUIRED");
        const endTime = requireTuyaEpochMilliseconds(body.endTime, "ENERGYIQ_TUYA_END_TIME_REQUIRED");
        if (endTime <= startTime) throw new Error("ENERGYIQ_TUYA_TIME_WINDOW_INVALID");
        const artifact = await (dependencies.syncTuyaEnergyReadings
          ?? DEFAULT_ENERGY_API_DEPENDENCIES.syncTuyaEnergyReadings!)({
          startTime,
          endTime,
          devices: connector.devices,
        });
        const content = Buffer.from(`${JSON.stringify(artifact)}\n`, "utf8");
        const sourceSha256 = createHash("sha256").update(content).digest("hex");
        const existing = context.metadataStore.energyIq.findImportBatchBySha({
          project_id: projectId,
          source_sha256: sourceSha256,
        });
        if (existing) {
          return {
            status: 200,
            body: createSuccessResult({ batch: toEnergyImportBatchDto(existing), duplicate: true }),
          };
        }
        const inspection = inspectEnergyTuyaArtifact(content);
        const filename = `tuya-report-logs-${artifact.request.startTime}-${artifact.request.endTime}.json`;
        const fileRef = context.fileAssetService.createRef({
          user_id: user.id,
          workspace_id: project.workspace_id,
          filename,
          content,
          declared_mime_type: "application/json",
          source: "artifact",
          metadata: {
            purpose: "energyiq_import",
            projectId,
            provider: "tuya",
            region: artifact.region,
          },
        });
        const batch = context.metadataStore.energyIq.createImportBatch({
          id: `energy-import-${randomUUID()}`,
          workspace_id: project.workspace_id,
          project_id: projectId,
          source_kind: "tuya",
          source_sha256: sourceSha256,
          filename,
          file_asset_ref_id: fileRef.ref.id,
          status: "inspected",
          inspection,
          created_by: user.id,
        });
        return {
          status: 201,
          body: createSuccessResult({ batch: toEnergyImportBatchDto(batch), duplicate: false }),
        };
      }
      if (segments[3] === "excel" && request.method === "POST") {
        if (!request.headers["content-type"]?.includes("multipart/form-data")) {
          throw new Error("ENERGYIQ_EXCEL_MULTIPART_REQUIRED");
        }
        const { file } = await readMultipartUpload(request);
        // Readings files: an Excel workbook or the same columns as CSV; the reader detects which.
        if (!/\.(xlsx|csv)$/u.test(file.filename.toLowerCase())) {
          throw new Error("ENERGYIQ_EXCEL_FILE_INVALID");
        }
        const { batch, duplicate } = await createReadingsImportBatch(context, project, user, file);
        return {
          status: duplicate ? 200 : 201,
          body: createSuccessResult({ batch: toEnergyImportBatchDto(batch), duplicate }),
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "data-coverage" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const project = context.metadataStore.energyIq.getProject(projectId);
      return await withEnergyProjectPublicationReadLock({
        metadataStore: context.metadataStore,
        workspaceId: project.workspace_id,
        projectId,
      }, async () => ({
        status: 200,
        body: createSuccessResult({
          coverage: await readEnergyFactCoverage({
            metadataStore: context.metadataStore,
            workspaceId: project.workspace_id,
            projectId,
            dataSnapshotId: context.metadataStore.energyIq.getProject(projectId).data_snapshot_id,
            resource: "electricity",
          }),
        }),
      }));
    }
    // Which meters are actually reporting. Everyone who can read the project can see this: a meter that
    // stopped sending is something the site notices, not something only an administrator should discover.
    // Data availability: how much of a period each meter's readings were actually received, against HDB's 95%.
    if (segments[0] === "projects" && segments[2] === "data-availability" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      if (!resolveEnergyProjectCapabilities({ metadataStore: context.metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId }).readProjectInformation) throw Error("ENERGYIQ_PROJECT_FORBIDDEN");
      const project = context.metadataStore.energyIq.getProject(projectId);
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const period = resolveDataAvailabilityPeriod({
        from: requestUrl.searchParams.get("from"),
        to: requestUrl.searchParams.get("to"),
        nowMs: Date.now(),
        timezone: project.timezone,
      });
      return await withEnergyProjectPublicationReadLock({
        metadataStore: context.metadataStore,
        workspaceId: project.workspace_id,
        projectId,
      }, async () => {
        const snapshot = context.metadataStore.energyIq.findCurrentDataSnapshot(projectId);
        const hierarchyRevisionId = project.hierarchy_revision_id;
        const meterPoints = snapshot && hierarchyRevisionId ? resolveEnergyPublishedMeterPoints({
          metadataStore: context.metadataStore,
          projectId,
          hierarchyRevisionId,
          resource: "electricity",
        }) : [];
        const details = hierarchyRevisionId ? readPublishedMeterDetails(context.metadataStore, projectId, hierarchyRevisionId) : new Map();
        const [health, intervals] = snapshot && meterPoints.length ? await Promise.all([
          readEnergyMeterDataHealth({
            metadataStore: context.metadataStore,
            workspaceId: project.workspace_id,
            projectId,
            dataSnapshotId: snapshot.id,
            resource: "electricity",
            meterPoints,
          }),
          readEnergyMeterIntervalCoverage({
            metadataStore: context.metadataStore,
            workspaceId: project.workspace_id,
            projectId,
            dataSnapshotId: snapshot.id,
            resource: "electricity",
            meterPointIds: meterPoints.map((meterPoint) => meterPoint.meterPointId),
            fromMs: period.fromMs,
            toMs: period.toMs,
          }),
        ]) : [[], []];
        // A site connected part-way through the period is counted from its first reading, not from before it existed.
        const firstReadingMs = Math.min(...health.flatMap((meterPoint) => {
          const first = meterPoint.coverageFrom ?? meterPoint.readingFrom;
          return first ? [Date.parse(first)] : [];
        }));
        const counted = startAtFirstReading(period, Number.isFinite(firstReadingMs) ? firstReadingMs : undefined, project.timezone);
        const summary = summariseDataAvailability({
          idleWhenQuiet: readIdleWhenQuietMeters({ metadataStore: context.metadataStore, projectId }),
          fromMs: counted.fromMs,
          toMs: counted.toMs,
          dayStartsMs: localDayStarts(counted.from, counted.to, project.timezone),
          meters: meterPoints.map((meterPoint) => {
            const detail = details.get(meterPoint.meterPointId);
            return {
              meterPointId: meterPoint.meterPointId,
              name: detail?.name ?? meterPoint.sourceLabel,
              ...(detail?.location ? { location: detail.location } : {}),
              ...(detail?.notInUse ? { notInUse: detail.notInUse } : {}),
            };
          }),
          intervals,
          lastReadingAt: new Map(health.flatMap((meterPoint) => {
            const last = meterPoint.coverageTo ?? meterPoint.readingTo;
            return last ? [[meterPoint.meterPointId, last] as const] : [];
          })),
        });
        // Meters offline right now, from the 15-minute live check, so the fault can be chased before the hours add up.
        const offWithLights = new Set([...details].filter(([, detail]) => detail.offWithLights).map(([id]) => id));
        const offlineNow = new Map(readOfflineMeters({ db: context.metadataStore.db, projectId, offWithLights }).map((meter) => [meter.meterPointId, meter.offlineSince]));
        const meters = summary.meters.map((meter) => offlineNow.has(meter.meterPointId) && meter.status !== "not_in_use"
          ? { ...meter, offlineSince: offlineNow.get(meter.meterPointId)! }
          : meter);
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult({ from: counted.from, to: counted.to, timezone: project.timezone, ...summary, meters }),
        };
      });
    }
    if (segments[0] === "projects" && segments[2] === "meter-health" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      if (!resolveEnergyProjectCapabilities({ metadataStore: context.metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId }).readProjectInformation) throw Error("ENERGYIQ_PROJECT_FORBIDDEN");
      const project = context.metadataStore.energyIq.getProject(projectId);
      return await withEnergyProjectPublicationReadLock({
        metadataStore: context.metadataStore,
        workspaceId: project.workspace_id,
        projectId,
      }, async () => {
        const snapshot = context.metadataStore.energyIq.findCurrentDataSnapshot(projectId);
        const hierarchyRevisionId = project.hierarchy_revision_id;
        if (!snapshot || !hierarchyRevisionId) {
          return { status: 200, headers: { "Cache-Control": "private, no-store" }, body: createSuccessResult({ meters: [], summary: { total: 0, usable: 0, insufficientHistory: 0, noReadings: 0 } }) };
        }
        const meterPoints = resolveEnergyPublishedMeterPoints({
          metadataStore: context.metadataStore,
          projectId,
          hierarchyRevisionId,
          resource: "electricity",
        });
        const health = await readEnergyMeterDataHealth({
          metadataStore: context.metadataStore,
          workspaceId: project.workspace_id,
          projectId,
          dataSnapshotId: snapshot.id,
          resource: "electricity",
          meterPoints,
        });
        const details = readPublishedMeterDetails(context.metadataStore, projectId, hierarchyRevisionId);
        // Online at the latest live check and able to rightly use nothing: a meter quiet for hours is then idle (its
        // total has not moved), not stopped. Never lighting on a lights-on-hours site, nor a meter always on by design.
        const idle = readIdleWhenQuietMeters({ metadataStore: context.metadataStore, projectId });
        const meters = health.map((meterPoint) => ({
          meterPointId: meterPoint.meterPointId,
          name: details.get(meterPoint.meterPointId)?.name ?? meterPoint.sourceLabel,
          sourceLabel: meterPoint.sourceLabel,
          status: meterPoint.status,
          ...(details.get(meterPoint.meterPointId)?.notInUse ? { notInUse: details.get(meterPoint.meterPointId)!.notInUse } : {}),
          ...(meterPoint.coverageTo ?? meterPoint.readingTo ? { lastReadingAt: meterPoint.coverageTo ?? meterPoint.readingTo } : {}),
          ...(idle.has(meterPoint.meterPointId) ? { idleWhenQuiet: true } : {}),
        }));
        const summary = meters.reduce((total, meterPoint) => {
          if (meterPoint.status === "usable") total.usable += 1;
          else if (meterPoint.status === "insufficient_history") total.insufficientHistory += 1;
          else total.noReadings += 1;
          return total;
        }, { total: meters.length, usable: 0, insufficientHistory: 0, noReadings: 0 });
        // The site's data runs as far as its furthest-reporting meter.
        const dataThrough = meters.map((meterPoint) => meterPoint.lastReadingAt).filter((value): value is string => !!value).sort().at(-1);
        return { status: 200, headers: { "Cache-Control": "private, no-store" }, body: createSuccessResult({ meters, summary, ...(dataThrough ? { dataThrough } : {}) }) };
      });
    }
    // Overview's live power: the site's latest 15-minute meter readings. Not published data; never cached.
    if (segments[0] === "projects" && segments[2] === "live" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const capabilities = resolveEnergyProjectCapabilities({ metadataStore: context.metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId });
      if (!capabilities.readProjectInformation) throw Error("ENERGYIQ_PROJECT_FORBIDDEN");
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(readLiveSiteReadings({ metadataStore: context.metadataStore, projectId })),
      };
    }
    // The bell's site alerts: automatic reports that are ready and, for administrators, a daily live update that failed.
    if (segments[0] === "projects" && segments[2] === "alerts") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const capabilities = resolveEnergyProjectCapabilities({ metadataStore: context.metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId });
      if (!capabilities.readProjectInformation) throw Error("ENERGYIQ_PROJECT_FORBIDDEN");
      if (segments.length === 3 && request.method === "GET") {
        const { findReportService } = await import("../report-agent/report-service.js");
        const reportRuns = capabilities.readReports ? findReportService(context.metadataStore)?.store.list(projectId) ?? [] : [];
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(readSiteAlerts({
            metadataStore: context.metadataStore,
            projectId,
            userId: user.id,
            includeReports: capabilities.readReports,
            includeSync: capabilities.publishConfiguration,
            // Meters that stopped sending are for the people who look after the hardware, not everyone who runs the site.
            includeHardware: capabilities.manageLiveConnection,
            reportRuns,
          })),
        };
      }
      if (segments.length === 4 && segments[3] === "read" && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        markSiteAlertRead({ db: context.metadataStore.db, userId: user.id, projectId, key: body.key });
        return { status: 200, headers: { "Cache-Control": "private, no-store" }, body: createSuccessResult({ read: true }) };
      }
    }
    if (segments[0] === "projects" && segments[2] === "information" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      return await withEnergyProjectPublicationReadLock({ metadataStore: context.metadataStore, workspaceId: context.workspaceId, projectId }, async () => ({ status: 200, headers: { "Cache-Control": "private, no-store" }, body: createSuccessResult(readEnergyProjectInformation(context.metadataStore, user.id, context.workspaceId, projectId)) }));
    }
    if (segments[0] === "projects" && segments[2] === "facility" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const projectForLock = context.metadataStore.energyIq.getProject(projectId);
      return await withEnergyProjectPublicationReadLock({ metadataStore: context.metadataStore, workspaceId: projectForLock.workspace_id, projectId }, async () => ({
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(readEnergyFacilityView(context.metadataStore, user.id, context.workspaceId, projectId))
      }));
    }
    if (segments[0] === "projects" && segments[2] === "operational-policies") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      if (!resolveEnergyProjectCapabilities({ metadataStore: context.metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId }).editConfiguration) throw Error("ENERGYIQ_PROJECT_FORBIDDEN");
      if (request.method !== "GET") requireProjectArea(context, user, projectId, ["hours_rate"], "write");
      if (segments.length === 3 && request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult(createOperationalPolicyConfiguration(context, projectId)),
        };
      }
      if (segments.length === 4 && segments[3] === "select" && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        if (body.kind !== "tariff" && body.kind !== "calendar") throw new Error("ENERGYIQ_POLICY_KIND_INVALID");
        if (typeof body.version !== "string" || !body.version.trim()) throw new Error("ENERGYIQ_OPERATIONAL_POLICY_VERSION_REQUIRED");
        if (body.expectedVersion !== null && typeof body.expectedVersion !== "string") throw new Error("ENERGYIQ_POLICY_EXPECTED_VERSION_REQUIRED");
        const project = context.metadataStore.energyIq.getProject(projectId);
        const policy = context.metadataStore.energyIq.operationalPolicy;
        const binding = policy.getActivePolicyVersions(projectId);
        const current = body.kind === "tariff" ? binding.tariff_schedule_version ?? project.tariff_schedule_version : binding.business_calendar_version ?? project.business_calendar_version;
        if ((current ?? null) !== body.expectedVersion) throw new Error("ENERGYIQ_POLICY_VERSION_CONFLICT");
        policy.activateProjectPolicies({ project_id: projectId, updated_by: user.id,
          ...(body.kind === "tariff" ? { tariff_schedule_version: body.version } : { business_calendar_version: body.version }) });
        return { status: 200, body: createSuccessResult(createOperationalPolicyConfiguration(context, projectId)) };
      }
      if (segments.length === 4 && segments[3] === "tariff" && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const revision = context.metadataStore.energyIq.operationalPolicy.publishTariffSchedule({
          version_id: `tariff-${randomUUID()}`,
          project_id: projectId,
          entries: parseTariffScheduleEntries(body.entries),
          published_by: user.id,
          activate: true,
        });
        const analysisContextPrewarm = await prewarmConfiguredAnalysisContext({
          context,
          dependencies,
          user,
          projectId,
          trigger: "tariff",
        });
        return {
          status: 201,
          body: createSuccessResult({
            revision,
            configuration: createOperationalPolicyConfiguration(context, projectId),
            analysisContextPrewarm: toAnalysisContextPrewarmReadModel(analysisContextPrewarm),
          }),
        };
      }
      if (segments.length === 4 && segments[3] === "calendar" && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const revision = context.metadataStore.energyIq.operationalPolicy.publishOperatingCalendar({
          version_id: `calendar-${randomUUID()}`,
          project_id: projectId,
          entries: parseOperatingCalendarEntries(body.entries),
          academic_periods: resolveAcademicCalendarPeriodsForPublication(
            context,
            projectId,
            body.academicPeriods,
          ),
          published_by: user.id,
          activate: true,
        });
        const analysisContextPrewarm = await prewarmConfiguredAnalysisContext({
          context,
          dependencies,
          user,
          projectId,
          trigger: "calendar",
        });
        return {
          status: 201,
          body: createSuccessResult({
            revision,
            configuration: createOperationalPolicyConfiguration(context, projectId),
            analysisContextPrewarm: toAnalysisContextPrewarmReadModel(analysisContextPrewarm),
          }),
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "setup") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      if (!resolveEnergyProjectCapabilities({ metadataStore: context.metadataStore, userId: user.id, workspaceId: context.workspaceId, projectId }).editConfiguration) throw Error("ENERGYIQ_PROJECT_FORBIDDEN");
      if (segments.length === 3 && request.method === "GET") {
        const projectForLock = context.metadataStore.energyIq.getProject(projectId);
        return await withEnergyProjectPublicationReadLock({
          metadataStore: context.metadataStore,
          workspaceId: projectForLock.workspace_id,
          projectId,
        }, async () => {
          const draft = context.metadataStore.energyIq.projectSetup.getDraft({
            project_id: projectId,
            user_id: user.id,
          });
          return {
            status: 200,
            body: createSuccessResult({
              project: context.metadataStore.energyIq.getProject(projectId),
              overviewProfile: resolveProjectOverviewProfile(context.metadataStore, projectId),
              draft,
              validation: context.metadataStore.energyIq.projectSetup.validateDraft(projectId),
              published: {
                tiers: context.metadataStore.energyIq.listTierDefinitions(projectId),
                nodes: context.metadataStore.energyIq.listProjectNodes(projectId),
                revisions: context.metadataStore.energyIq.projectSetup.listHierarchyRevisions(projectId),
                templateRevisions: context.metadataStore.energyIq.templates.listProjectRevisions(projectId),
              },
            }),
          };
        });
      }
      if (segments[3] === "draft" && request.method === "PUT") {
        requireProjectArea(context, user, projectId, ["facility"], "write");
        const body = requireRecord(await readJsonBody(request));
        const draft = context.metadataStore.energyIq.projectSetup.saveDraft({
          project_id: projectId,
          expected_revision: requireInteger(body.expectedRevision, "ENERGYIQ_SETUP_REVISION_REQUIRED"),
          user_id: user.id,
          document: parseProjectSetupDocument(body.document)
        });
        return {
          status: 200,
          body: createSuccessResult({
            draft,
            validation: context.metadataStore.energyIq.projectSetup.validateDraft(projectId)
          })
        };
      }
      if (segments[3] === "validate" && request.method === "POST") {
        return {
          status: 200,
          body: createSuccessResult(
            context.metadataStore.energyIq.projectSetup.validateDraft(projectId)
          )
        };
      }
      if (segments[3] === "publish" && request.method === "POST") {
        requireProjectArea(context, user, projectId, ["facility"], "write");
        const body = requireRecord(await readJsonBody(request));
        return await publishAgentProjectSetup(context, projectId, body, dependencies);
      }
      if (segments[3] === "apply" && request.method === "POST") {
        // Saving makes a change live, so whoever may change the Facility, hours and rate, or notes may apply it.
        requireProjectArea(context, user, projectId, ["facility", "hours_rate", "notes"], "write");
        return await applyProjectChangesNow(context, projectId, dependencies);
      }
    }
    if (segments[0] === "projects" && segments[2] === "metric-config" && segments.length === 3) {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      if (request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult({
            catalog: context.metadataStore.energyIq.metrics.listRevisions(),
            config: context.metadataStore.energyIq.metrics.getProjectConfig(projectId)
          })
        };
      }
      if (request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        const selectedMetricRevisionIds = requireStringArray(
          body.selectedMetricRevisionIds,
          "ENERGYIQ_METRIC_SELECTION_REQUIRED"
        );
        return {
          status: 200,
          body: createSuccessResult({
            catalog: context.metadataStore.energyIq.metrics.listRevisions(),
            config: context.metadataStore.energyIq.metrics.saveProjectConfig({
              project_id: projectId,
              expected_revision: requireInteger(
                body.expectedRevision,
                "ENERGYIQ_METRIC_CONFIG_REVISION_REQUIRED"
              ),
              selected_metric_revision_ids: selectedMetricRevisionIds,
              updated_by: user.id
            })
          })
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "rule-config" && segments.length === 3) {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      if (request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult({
            catalog: context.metadataStore.energyIq.rules.listRevisions(),
            config: context.metadataStore.energyIq.rules.getProjectConfig(projectId)
          })
        };
      }
      if (request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        const selectedRuleRevisionIds = requireStringArray(
          body.selectedRuleRevisionIds,
          "ENERGYIQ_RULE_SELECTION_REQUIRED"
        );
        return {
          status: 200,
          body: createSuccessResult({
            catalog: context.metadataStore.energyIq.rules.listRevisions(),
            config: context.metadataStore.energyIq.rules.saveProjectConfig({
              project_id: projectId,
              expected_revision: requireInteger(
                body.expectedRevision,
                "ENERGYIQ_RULE_CONFIG_REVISION_REQUIRED"
              ),
              selected_rule_revision_ids: selectedRuleRevisionIds,
              updated_by: user.id
            })
          })
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "template-draft" && segments.length === 3) {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const setupDraft = context.metadataStore.energyIq.projectSetup.getDraft({
        project_id: projectId,
        user_id: user.id,
      });
      const tierDefinitionIds = [...setupDraft.document.tiers]
        .sort((left, right) => right.ordinal - left.ordinal)
        .map((tier) => tier.id);
      if (request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult({
            catalog: context.metadataStore.energyIq.templates.listComponentRevisions(),
            draft: context.metadataStore.energyIq.templates.getProjectDraft({
              project_id: projectId,
              tier_definition_ids: tierDefinitionIds,
            }),
          }),
        };
      }
      if (request.method === "PUT") {
        const body = requireRecord(await readJsonBody(request));
        return {
          status: 200,
          body: createSuccessResult({
            catalog: context.metadataStore.energyIq.templates.listComponentRevisions(),
            draft: context.metadataStore.energyIq.templates.saveProjectDraft({
              project_id: projectId,
              expected_revision: requireInteger(
                body.expectedRevision,
                "ENERGYIQ_TEMPLATE_DRAFT_REVISION_REQUIRED",
              ),
              tier_definition_ids: tierDefinitionIds,
              document: parseTemplateDraftDocument(body.document),
              updated_by: user.id,
            }),
          }),
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "template-change-context" && segments.length === 3) {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      if (request.method !== "GET") throw new Error("ENERGYIQ_TEMPLATE_CHANGE_METHOD_INVALID");
      const projectForLock = context.metadataStore.energyIq.getProject(projectId);
      return await withEnergyProjectPublicationReadLock({
        metadataStore: context.metadataStore,
        workspaceId: projectForLock.workspace_id,
        projectId,
      }, async () => {
        const project = context.metadataStore.energyIq.getProject(projectId);
        const revision = context.metadataStore.energyIq.templates.getLatestProjectRevision(projectId);
        if (!revision) throw new Error("ENERGYIQ_TEMPLATE_CHANGE_BASE_REVISION_REQUIRED");
        const overviewDefinition = context.metadataStore.energyIq.overviewDefinitions.get(revision.revision_id);
        if (!overviewDefinition) throw new Error("ENERGYIQ_OVERVIEW_DEFINITION_BASE_REQUIRED");
        return {
          status: 200,
          body: createSuccessResult({
            fixedIdentity: {
              workspaceId: project.workspace_id,
              projectId,
              scopeId: project.root_scope_id,
              dataSnapshotId: project.data_snapshot_id,
              projectReleaseId: revision.revision_id,
            },
            revision,
            overviewDefinition: overviewDefinition.definition,
            catalog: context.metadataStore.energyIq.templates.listComponentRevisions(),
            proposals: context.metadataStore.energyIq.templateChanges.listProject(projectId),
            rendererBoundary: {
              previewRenderer: "structured-template",
              customerRenderer: resolveProjectOverviewProfile(context.metadataStore, projectId)?.rendererKey ?? "energy-template",
              customerRendererAutomaticallyReordered: false,
              message: "This preview validates the structured Template Revision. A registered customer renderer remains unchanged until its renderer bridge or Coding Agent stage is approved.",
            },
          }),
        };
      });
    }
    if (segments[0] === "projects" && segments[2] === "ai-slot-presentation"
      && segments.length === 3 && request.method === "POST") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const rendererKey = resolveProjectOverviewProfile(context.metadataStore, projectId)?.rendererKey;
      if (rendererKey !== "preschool-overview") {
        throw new Error("ENERGYIQ_AI_SLOT_PRESENTATION_UNSUPPORTED");
      }
      const body = requireRecord(await readJsonBody(request));
      const mode = body.mode;
      if (mode !== "html" && mode !== "structured") {
        throw new Error("ENERGYIQ_AI_SLOT_PRESENTATION_MODE_INVALID");
      }
      const revision = context.metadataStore.energyIq.templates.getLatestProjectRevision(projectId);
      if (!revision) throw new Error("ENERGYIQ_TEMPLATE_CHANGE_BASE_REVISION_REQUIRED");
      const current = context.metadataStore.energyIq.overviewDefinitions.get(revision.revision_id);
      if (!current) throw new Error("ENERGYIQ_OVERVIEW_DEFINITION_BASE_REQUIRED");
      const policy = context.metadataStore.energyIq.reportTimePolicies
        .get(projectId, current.definition.timePolicyRevisionId);
      if (!policy) throw new Error("ENERGYIQ_REPORT_TIME_POLICY_REQUIRED");
      const published = context.metadataStore.energyIq.overviewDefinitions.publishFromRevision({
        project_id: projectId,
        expected_base_revision_id: revision.revision_id,
        renderer_key: current.renderer_key,
        definition: { ...current.definition, aiSlotPresentationMode: mode },
        report_time_policy: policy.policy,
        published_by: user.id,
        published_at: new Date().toISOString(),
      });
      return {
        status: 200,
        body: createSuccessResult({
          revision: published.revision,
          overviewDefinition: published.record.definition,
          diff: published.diff,
        }),
      };
    }
    if (segments[0] === "projects" && segments[2] === "template-change-proposals") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      const proposalId = segments[3] ? decodeURIComponent(segments[3]) : undefined;
      if (segments.length === 3 && request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult({
            proposals: context.metadataStore.energyIq.templateChanges.listProject(projectId),
          }),
        };
      }
      if (segments.length === 3 && request.method === "POST") {
        if (!context.templateChangeWorkflow) throw new Error("ENERGYIQ_TEMPLATE_CHANGE_WORKFLOW_REQUIRED");
        const body = requireRecord(await readJsonBody(request));
        const instruction = requireNonEmptyString(
          body.instruction,
          "ENERGYIQ_TEMPLATE_CHANGE_INSTRUCTION_REQUIRED",
        );
        if (instruction.length > 2_000) {
          throw new Error("ENERGYIQ_TEMPLATE_CHANGE_INSTRUCTION_INVALID");
        }
        const project = context.metadataStore.energyIq.getProject(projectId);
        const scopeId = optionalString(body.scopeId) ?? project.root_scope_id;
        const generated = await context.templateChangeWorkflow.propose({
          projectId,
          scopeId,
          instruction,
          user,
        });
        const proposal = context.metadataStore.energyIq.templateChanges.create({
          id: `template-change-${randomUUID()}`,
          workspace_id: generated.identity.workspaceId,
          project_id: generated.identity.projectId,
          base_revision_id: generated.identity.projectReleaseId,
          data_snapshot_id: generated.identity.dataSnapshotId,
          scope_id: generated.identity.scopeId,
          instruction,
          proposal: parseEnergyIqTemplateChangeProposalValue(generated.proposal),
          created_by: user.id,
          created_at: new Date().toISOString(),
        });
        return {
          status: 201,
          body: createSuccessResult({
            proposal,
            generation: { runId: generated.runId, sessionId: generated.sessionId },
          }),
        };
      }
      if (proposalId && segments[4] === "preview" && segments.length === 5 && request.method === "GET") {
        const proposal = context.metadataStore.energyIq.templateChanges.get(proposalId);
        if (!proposal || proposal.project_id !== projectId) throw new Error("ENERGYIQ_TEMPLATE_CHANGE_NOT_FOUND");
        return {
          status: 200,
          body: createSuccessResult({
            proposal,
            catalog: context.metadataStore.energyIq.templates.listComponentRevisions(),
            fixedIdentity: {
              workspaceId: proposal.workspace_id,
              projectId: proposal.project_id,
              scopeId: proposal.scope_id,
              dataSnapshotId: proposal.data_snapshot_id,
              projectReleaseId: proposal.base_revision_id,
            },
            rendererBoundary: {
              previewRenderer: "structured-template",
              customerRendererAutomaticallyReordered: false,
            },
          }),
        };
      }
      if (proposalId && segments[4] === "reject" && segments.length === 5 && request.method === "POST") {
        return {
          status: 200,
          body: createSuccessResult({
            proposal: context.metadataStore.energyIq.templateChanges.reject({
              id: proposalId,
              project_id: projectId,
              rejected_by: user.id,
              rejected_at: new Date().toISOString(),
            }),
          }),
        };
      }
      if (proposalId && segments[4] === "publish" && segments.length === 5 && request.method === "POST") {
        return {
          status: 200,
          body: createSuccessResult(context.metadataStore.energyIq.templateChanges.publish({
            id: proposalId,
            project_id: projectId,
            published_by: user.id,
            published_at: new Date().toISOString(),
          })),
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "overview-projection"
      && segments.length === 3 && request.method === "POST") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      requireEnergyAdminProject(context, user, projectId);
      if (!resolveProjectOverviewProfile(context.metadataStore, projectId)) {
        throw new Error("ENERGYIQ_OVERVIEW_PROFILE_NOT_CONFIGURED");
      }
      const projection = await withRecoveredEnergyProjectPublicationLock({
        context,
        userId: user.id,
        projectId,
      }, () => (dependencies.materializeCurrentOverviewProjection
        ?? DEFAULT_ENERGY_API_DEPENDENCIES.materializeCurrentOverviewProjection!)({
          metadataStore: context.metadataStore,
          dataGateway: context.dataGateway,
          user,
          workspaceId: context.workspaceId,
          projectId,
          forceRecompute: true,
        }));
      return {
        status: projection.changed ? 201 : 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult({
          changed: projection.changed,
          identity: projection.contextPackage.identity,
          evidenceRefs: projection.contextPackage.evidenceRefs,
        }),
      };
    }
    if (segments[0] === "projects" && segments[2] === "overview-projection"
      && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const projectionQuery = new URL(request.url ?? "", "http://energyiq.local").searchParams;
      const projection = await (dependencies.readCurrentOverviewProjection
        ?? DEFAULT_ENERGY_API_DEPENDENCIES.readCurrentOverviewProjection!)({
        metadataStore: context.metadataStore,
        dataGateway: context.dataGateway,
        user,
        workspaceId: context.workspaceId,
        projectId,
        ...(projectionQuery.get("expectedDataSnapshotId")
          ? { expectedDataSnapshotId: projectionQuery.get("expectedDataSnapshotId")! }
          : {}),
        ...(projectionQuery.get("expectedProjectReleaseId")
          ? { expectedProjectReleaseId: projectionQuery.get("expectedProjectReleaseId")! }
          : {}),
        ...(projectionQuery.get("expectedFrom")
          ? { expectedFrom: projectionQuery.get("expectedFrom")! }
          : {}),
        ...(projectionQuery.get("expectedTo")
          ? { expectedTo: projectionQuery.get("expectedTo")! }
          : {}),
      });
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(toCurrentOverviewProjectionReadModel(projection)),
      };
    }
    if (segments[0] === "projects" && segments[2] === "overview-lifecycle"
      && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const lifecycleQuery = new URL(request.url ?? "", "http://energyiq.local").searchParams;
      const expectedProjectionRef = lifecycleQuery.get("expectedProjectionRef");
      if (!expectedProjectionRef) throw new Error("ENERGYIQ_OVERVIEW_PROJECTION_REF_REQUIRED");
      const lifecycle = await (dependencies.readCurrentOverviewLifecycle
        ?? DEFAULT_ENERGY_API_DEPENDENCIES.readCurrentOverviewLifecycle!)({
        metadataStore: context.metadataStore,
        dataGateway: context.dataGateway,
        user,
        workspaceId: context.workspaceId,
        projectId,
        expectedProjectionRef,
      });
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(lifecycle),
      };
    }
    if (segments[0] === "projects" && segments[2] === "saved-analyses") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const projectAccessContext = resolveEnergyAccessContext({
        metadataStore: context.metadataStore,
        user,
        requestedWorkspaceId: context.workspaceId,
      });
      const projectAccess = projectAccessContext.projects.find((project) => project.id === projectId);
      if (!projectAccess || projectAccess.workspaceId !== projectAccessContext.activeWorkspaceId) {
        throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
      }
      if (projectAccess.status !== "published" && projectAccessContext.role !== "admin") {
        throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
      }
      if (segments.length === 3 && request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult({
            items: context.metadataStore.energyIq.savedAnalyses
              .listProject(projectId)
              .map(toEnergySavedAnalysisSummary),
          }),
        };
      }
      if (segments[3] === "overview-comparison-candidates" && segments.length === 4 && request.method === "GET") {
        return {
          status: 200,
          body: createSuccessResult({
            items: context.metadataStore.energyIq.savedAnalyses
              .listProject(projectId)
              .flatMap((record) => {
                try {
                  const candidate = toEnergySavedOverviewComparisonCandidate(record);
                  return candidate ? [candidate] : [];
                } catch (error) {
                  if (error instanceof Error
                    && error.message === "ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID") return [];
                  throw error;
                }
              }),
          }),
        };
      }
      if (segments.length === 3 && request.method === "POST") {
        const body = requireRecord(await readJsonBody(request));
        const query = parseQueryContextRequest({ ...body, projectId });
        if (query.resource === "water") throw new Error("ENERGYIQ_SAVED_ANALYSIS_RESOURCE_INVALID");
        const resolution = await resolveProjectAnalysis({
          metadataStore: context.metadataStore,
          dataGateway: context.dataGateway,
          user,
          workspaceId: context.workspaceId,
          request: query,
        });
        if (resolution.status !== "ready") throw new Error("ENERGYIQ_PROJECT_ANALYSIS_CONFIGURATION_REQUIRED");
        const { analysis, context: energyContext } = resolution.snapshot;
        requireDecisionGradeCoverage(analysis);
        const templateRevision = requireSnapshotTemplateRevision(context, resolution.snapshot);
        const viewState = parseRequestedSavedAnalysisViewState(body.viewState);
        const aiArtifact = await parseRequestedSavedAnalysisAiArtifact(
          body.aiArtifact,
          resolution.snapshot,
          context,
          user,
        );
        const rerunQuery = savedAnalysisRerunQuery(query);
        const record = context.metadataStore.energyIq.savedAnalyses.create({
          id: `saved-analysis-${randomUUID()}`,
          series_id: `saved-analysis-series-${randomUUID()}`,
          project_id: projectId,
          workspace_id: projectAccessContext.activeWorkspaceId,
          scope_id: energyContext.scopeId,
          scope_name: energyContext.scopeName,
          resource: "electricity",
          title: optionalString(body.title) ?? `${energyContext.scopeName} · ${query.period ?? "Custom"}`,
          query_json: JSON.stringify(rerunQuery),
          analysis_json: JSON.stringify(analysis),
          snapshot_json: JSON.stringify(resolution.snapshot),
          ...(viewState ? { view_state_json: JSON.stringify(viewState) } : {}),
          ...(aiArtifact ? { ai_result_json: JSON.stringify(aiArtifact) } : {}),
          template_revision_id: templateRevision.revision_id,
          data_snapshot_id: analysis.provenance.dataSnapshotId,
          created_by: user.id,
        });
        return {
          status: 201,
          body: createSuccessResult(toEnergySavedAnalysisDetail(record, templateRevision, context)),
        };
      }
      if (segments[3] && segments.length === 4 && request.method === "GET") {
        const record = requireSavedAnalysisForProject(context, projectId, decodeURIComponent(segments[3]));
        return {
          status: 200,
          body: createSuccessResult(toEnergySavedAnalysisDetail(
            record,
            requireSavedAnalysisTemplateRevision(context, record),
            context,
          )),
        };
      }
      if (segments[3] && segments[4] === "ai-result" && segments.length === 5 && request.method === "POST") {
        const previous = requireSavedAnalysisForProject(context, projectId, decodeURIComponent(segments[3]));
        if (previous.created_by !== user.id) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_FORBIDDEN");
        const snapshot = parseSavedAnalysisSnapshot(previous);
        if (!snapshot) throw new Error("ENERGYIQ_SAVED_ANALYSIS_SNAPSHOT_INVALID");
        const body = requireRecord(await readJsonBody(request));
        const aiArtifact = await parseRequestedSavedAnalysisAiArtifact(
          body.aiArtifact,
          snapshot,
          context,
          user,
        );
        if (!aiArtifact) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
        const record = context.metadataStore.energyIq.savedAnalyses.attachAiResult({
          id: previous.id,
          ai_result_json: JSON.stringify(aiArtifact),
        });
        return {
          status: 200,
          body: createSuccessResult(toEnergySavedAnalysisDetail(
            record,
            requireSavedAnalysisTemplateRevision(context, record),
            context,
          )),
        };
      }
      if (segments[3] && segments[4] === "rerun" && segments.length === 5 && request.method === "POST") {
        const previous = requireSavedAnalysisForProject(context, projectId, decodeURIComponent(segments[3]));
        const query = parseSavedAnalysisQuery(previous);
        const resolution = await resolveProjectAnalysis({
          metadataStore: context.metadataStore,
          dataGateway: context.dataGateway,
          user,
          workspaceId: context.workspaceId,
          request: query,
        });
        if (resolution.status !== "ready") throw new Error("ENERGYIQ_PROJECT_ANALYSIS_CONFIGURATION_REQUIRED");
        const { analysis, context: energyContext } = resolution.snapshot;
        requireDecisionGradeCoverage(analysis);
        const templateRevision = requireSnapshotTemplateRevision(context, resolution.snapshot);
        const record = context.metadataStore.energyIq.savedAnalyses.create({
          id: `saved-analysis-${randomUUID()}`,
          series_id: previous.series_id,
          project_id: previous.project_id,
          workspace_id: previous.workspace_id,
          scope_id: energyContext.scopeId,
          scope_name: energyContext.scopeName,
          resource: "electricity",
          title: previous.title,
          query_json: previous.query_json,
          analysis_json: JSON.stringify(analysis),
          snapshot_json: JSON.stringify(resolution.snapshot),
          ...(previous.view_state_json ? { view_state_json: previous.view_state_json } : {}),
          template_revision_id: templateRevision.revision_id,
          data_snapshot_id: analysis.provenance.dataSnapshotId,
          rerun_of_id: previous.id,
          created_by: user.id,
        });
        return {
          status: 201,
          body: createSuccessResult(toEnergySavedAnalysisDetail(record, templateRevision, context)),
        };
      }
    }
    if (segments[0] === "projects" && segments[2] === "published-template" && segments.length === 3 && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      resolveEnergyQueryContext({
        metadataStore: context.metadataStore,
        user,
        workspaceId: context.workspaceId,
        request: { projectId, scopeId: "project", period: "Yesterday" },
      });
      const catalog = context.metadataStore.energyIq.templates.listComponentRevisions();
      const revision = context.metadataStore.energyIq.templates.getLatestProjectRevision(projectId);
      const document = revision?.document ?? createDefaultTemplateDocument(
        catalog,
        [...context.metadataStore.energyIq.listTierDefinitions(projectId)]
          .sort((left, right) => right.ordinal - left.ordinal)
          .map((tier) => tier.id),
      );
      return {
        status: 200,
        body: createSuccessResult({
          source: revision ? "published-revision" : "compatibility-default",
          revision,
          document,
          catalog,
        }),
      };
    }
    if (segments[0] === "analysis"
      && segments[1] === "sessions"
      && segments[2] === "continue-current"
      && request.method === "POST") {
      const body = requireRecord(await readJsonBody(request));
      const sourceSessionId = requireNonEmptyString(
        body.sourceSessionId,
        "ENERGYIQ_SESSION_FORK_SOURCE_SESSION_REQUIRED",
      );
      const target = requireRecord(
        body.target,
        "ENERGYIQ_SESSION_FORK_TARGET_REQUIRED",
      );
      const targetProjectId = requireNonEmptyString(
        target.projectId,
        "ENERGYIQ_SESSION_FORK_TARGET_PROJECT_REQUIRED",
      );
      const targetScopeId = requireNonEmptyString(
        target.scopeId,
        "ENERGYIQ_SESSION_FORK_TARGET_SCOPE_REQUIRED",
      );
      const targetResource = requireNonEmptyString(
        target.resource,
        "ENERGYIQ_SESSION_FORK_TARGET_RESOURCE_REQUIRED",
      );
      if (targetResource !== "electricity" && targetResource !== "water") {
        throw new Error("ENERGYIQ_SESSION_FORK_TARGET_RESOURCE_INVALID");
      }
      let sourceSession;
      try {
        sourceSession = context.metadataStore.sessions.get({
          user_id: context.userId,
          session_id: sourceSessionId,
        });
      } catch {
        throw new Error("ENERGYIQ_SESSION_FORK_SOURCE_NOT_FOUND");
      }
      if (
        sourceSession.workspace_id !== context.workspaceId
        || sourceSession.project_id !== targetProjectId
      ) {
        throw new Error("ENERGYIQ_SESSION_FORK_TARGET_IDENTITY_MISMATCH");
      }
      const sourceInspection = inspectLatestAuthoritativeEnergyContextSnapshots(
        context.metadataStore.contextPackageSnapshots.iterateBySession({
          user_id: context.userId,
          session_id: sourceSessionId,
        }),
      );
      const inspectedSourceContext = sourceInspection.status === "available"
        ? sourceInspection.context
        : undefined;
      const sourceContext = inspectedSourceContext
        && inspectedSourceContext.workspaceId === context.workspaceId
        && inspectedSourceContext.projectId === targetProjectId
        ? inspectedSourceContext
        : undefined;
      const sessionId = `session-${randomUUID()}`;
      const sourceRun = context.metadataStore.runs.findLatestBySession({
        user_id: context.userId,
        session_id: sourceSessionId,
      });
      const resolved = await resolveRequestedPublishedEnergyQueryContext({
        context,
        user,
        query: {
          projectId: targetProjectId,
          scopeId: targetScopeId,
          resource: targetResource,
          analysisWindow: "all-available",
        },
        dependencies,
      });
      const energyContext: SessionEnergyContextDto = {
        workspaceId: resolved.context.workspaceId,
        projectId: resolved.context.projectId,
        projectName: resolved.context.projectName,
        scopeId: resolved.context.scopeId,
        scopeName: resolved.context.scopeName,
        scopeType: resolved.context.scopeType,
        resource: resolved.context.resource,
        timezone: resolved.context.timezone,
        from: resolved.context.from,
        to: resolved.context.to,
        hierarchyRevisionId: resolved.context.hierarchyRevisionId,
        meterMappingRevisionId: resolved.context.meterMappingRevisionId,
        meterFormulaRevisionId: resolved.context.meterFormulaRevisionId,
        ...(resolved.projectRelease?.id
          ? { projectReleaseId: resolved.projectRelease.id }
          : {}),
        dataSnapshotId: resolved.context.dataSnapshotId,
        forkedFromSessionId: sourceSessionId,
        ...(sourceContext && sourceRun
          ? {
              forkedFromContextStatus: "available" as const,
              forkedFromRunId: sourceContext.sourceRunId ?? sourceRun.id,
              forkedFromFrom: sourceContext.from,
              forkedFromTo: sourceContext.to,
            }
          : {
              forkedFromContextStatus: "unavailable" as const,
              forkedFromUnavailableReason: sourceRun
                ? "source-context-unavailable" as const
                : "source-run-unavailable" as const,
            }),
      };
      const session = context.metadataStore.sessions.createWithEnergyContext({
        user_id: context.userId,
        id: sessionId,
        workspace_id: energyContext.workspaceId,
        project_id: energyContext.projectId,
        title: "New data task",
        title_source: "fallback",
        energy_context: energyContext,
      });
      return {
        status: 201,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult({
          session: {
            id: session.id,
            threadId: session.id,
            workspaceId: session.workspace_id,
            projectId: session.project_id,
            title: session.title ?? "",
            titleSource: session.title_source ?? "fallback",
            createdAt: session.created_at,
            updatedAt: session.updated_at,
            lastMessageAt: session.last_message_at ?? session.updated_at,
          },
          energyContext,
        }),
      };
    }
    if (segments[0] === "query-context" && segments[1] === "resolve" && request.method === "POST") {
      const body = await readJsonBody(request);
      const query = parseQueryContextRequest(body);
      return {
        status: 200,
        body: createSuccessResult(await resolveRequestedEnergyQueryContext({
          context,
          user,
          query,
          dependencies,
        }))
      };
    }
    if (segments[0] === "analysis" && segments[1] === "execute" && request.method === "POST") {
      const body = await readJsonBody(request);
      const query = parseQueryContextRequest(body);
      const explorerAnchoredWindow = isRecord(body)
        && body.surface === "project-explorer"
        && (query.analysisWindow === "latest-complete-day"
          || query.analysisWindow === "current-overview-28d"
          || query.analysisWindow === "current-month-to-date");
      const preliminaryRun = query.analysisWindow === "all-available"
        ? await resolveRequestedPublishedEnergyQueryContext({
            context,
            user,
            query,
            dependencies,
          })
        : resolvePublishedEnergyQueryContext({
            metadataStore: context.metadataStore,
            user,
            workspaceId: context.workspaceId,
            request: explorerAnchoredWindow
              ? { ...query, scopeId: "project", period: "Last 30 days" }
              : query,
          });
      const explorerAnchoredWindowCacheKey = explorerAnchoredWindow
        ? JSON.stringify({
            userId: context.userId,
            workspaceId: preliminaryRun.context.workspaceId,
            projectId: preliminaryRun.context.projectId,
            resource: preliminaryRun.context.resource,
            analysisWindow: query.analysisWindow,
            dataSnapshotId: preliminaryRun.context.dataSnapshotId,
            hierarchyRevisionId: preliminaryRun.context.hierarchyRevisionId,
            meterMappingRevisionId: preliminaryRun.context.meterMappingRevisionId,
            meterFormulaRevisionId: preliminaryRun.context.meterFormulaRevisionId,
            metricVersion: preliminaryRun.context.metricVersion,
            businessCalendarVersion: preliminaryRun.context.businessCalendarVersion,
            tariffScheduleVersion: preliminaryRun.context.tariffScheduleVersion,
            projectReleaseId: preliminaryRun.projectRelease?.id ?? null,
          })
        : null;
      const cachedAnchoredWindow = touch(explorerAnchoredWindowCache, explorerAnchoredWindowCacheKey);
      const resolvedAnchoredWindow = cachedAnchoredWindow ?? (explorerAnchoredWindow
        ? await shareInFlight(explorerAnchoredWindowInFlight, explorerAnchoredWindowCacheKey, () => resolveExplorerAnchoredWindow({
            metadataStore: context.metadataStore,
            dataGateway: context.dataGateway,
            userId: context.userId,
            context: preliminaryRun.context,
            analysisWindow: query.analysisWindow === "current-overview-28d"
              || query.analysisWindow === "current-month-to-date"
              ? query.analysisWindow
              : "latest-complete-day",
          }))
        : null);
      if (explorerAnchoredWindowCacheKey && resolvedAnchoredWindow && !cachedAnchoredWindow) {
        explorerAnchoredWindowCache.set(explorerAnchoredWindowCacheKey, resolvedAnchoredWindow);
        while (explorerAnchoredWindowCache.size > EXPLORER_ANALYSIS_CACHE_LIMIT) {
          const oldestKey = explorerAnchoredWindowCache.keys().next().value as string | undefined;
          if (!oldestKey) break;
          explorerAnchoredWindowCache.delete(oldestKey);
        }
      }
      const energyContext = resolvedAnchoredWindow
        ? resolvePublishedEnergyQueryContext({
            metadataStore: context.metadataStore,
            user,
            workspaceId: context.workspaceId,
            request: {
              ...query,
              period: "Custom",
              from: resolvedAnchoredWindow.localFrom,
              to: resolvedAnchoredWindow.localTo,
            },
          }).context
        : preliminaryRun.context;
      const useExplorerCache = isRecord(body)
        && body.surface === "project-explorer"
        && body.bypassCache !== true;
      const explorerCacheKey = useExplorerCache
        ? JSON.stringify({
            userId: context.userId,
            workspaceId: energyContext.workspaceId,
            projectId: energyContext.projectId,
            scopeId: energyContext.scopeId,
            resource: energyContext.resource,
            from: energyContext.from,
            to: energyContext.to,
            dataSnapshotId: energyContext.dataSnapshotId,
            hierarchyRevisionId: energyContext.hierarchyRevisionId,
            meterMappingRevisionId: energyContext.meterMappingRevisionId,
            meterFormulaRevisionId: energyContext.meterFormulaRevisionId,
            metricVersion: energyContext.metricVersion,
            businessCalendarVersion: energyContext.businessCalendarVersion,
            tariffScheduleVersion: energyContext.tariffScheduleVersion,
            projectReleaseId: preliminaryRun.projectRelease?.id ?? null,
          })
        : null;
      const cachedExplorerAnalysis = touch(explorerAnalysisCache, explorerCacheKey);
      const analysis = cachedExplorerAnalysis ?? await shareInFlight(explorerAnalysisInFlight, explorerCacheKey, () => executeEnergyScopeAnalysisWithLatestAvailable({
          metadataStore: context.metadataStore,
          dataGateway: context.dataGateway,
          userId: context.userId,
          context: energyContext,
          ...(isRecord(body) && body.surface === "project-explorer"
            ? { profile: "explorer" as const }
            : {}),
        }));
      if (explorerCacheKey && !cachedExplorerAnalysis) {
        explorerAnalysisCache.set(explorerCacheKey, analysis);
        while (explorerAnalysisCache.size > EXPLORER_ANALYSIS_CACHE_LIMIT) {
          const oldestKey = explorerAnalysisCache.keys().next().value as string | undefined;
          if (!oldestKey) break;
          explorerAnalysisCache.delete(oldestKey);
        }
      }
      return {
        status: 200,
        body: createSuccessResult(analysis)
      };
    }
    if (segments[0] === "analysis" && segments[1] === "resolve" && request.method === "POST") {
      const body = requireRecord(await readJsonBody(request));
      const requestedQuery = parseQueryContextRequest(body);
      if (requestedQuery.analysisWindow === "current-project-overview") {
        if (body.scopeId !== "project" || body.resource !== "electricity") {
          throw new Error("ENERGYIQ_CURRENT_PROJECT_OVERVIEW_CONTEXT_INVALID");
        }
        if (requestedQuery.expectedProjectReleaseId === null) {
          throw new Error("ENERGYIQ_PROJECT_RELEASE_MISMATCH");
        }
        const projection = await (dependencies.readCurrentOverviewProjection
          ?? DEFAULT_ENERGY_API_DEPENDENCIES.readCurrentOverviewProjection!)({
          metadataStore: context.metadataStore,
          dataGateway: context.dataGateway,
          user,
          workspaceId: context.workspaceId,
          projectId: requestedQuery.projectId,
          ...(requestedQuery.expectedDataSnapshotId
            ? { expectedDataSnapshotId: requestedQuery.expectedDataSnapshotId }
            : {}),
          ...(requestedQuery.expectedProjectReleaseId
            ? { expectedProjectReleaseId: requestedQuery.expectedProjectReleaseId }
            : {}),
          ...(requestedQuery.from ? { expectedFrom: requestedQuery.from } : {}),
          ...(requestedQuery.to ? { expectedTo: requestedQuery.to } : {}),
        });
        return {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
          body: createSuccessResult(toCurrentOverviewProjectionReadModel(projection)),
        };
      }
      const resolvedAllAvailable = requestedQuery.analysisWindow === "all-available"
        ? await resolveRequestedPublishedEnergyQueryContext({
            context,
            user,
            query: requestedQuery,
            dependencies,
          })
        : null;
      const analysisRequest = resolvedAllAvailable
        ? {
            projectId: resolvedAllAvailable.context.projectId,
            scopeId: resolvedAllAvailable.context.scopeId,
            resource: resolvedAllAvailable.context.resource,
            period: "Custom" as const,
            from: resolvedAllAvailable.context.from,
            to: resolvedAllAvailable.context.to,
            expectedDataSnapshotId: resolvedAllAvailable.context.dataSnapshotId,
            expectedProjectReleaseId: resolvedAllAvailable.projectRelease?.id ?? null,
            expectedHierarchyRevisionId: resolvedAllAvailable.context.hierarchyRevisionId,
            expectedMeterMappingRevisionId: resolvedAllAvailable.context.meterMappingRevisionId,
            expectedMeterFormulaRevisionId: resolvedAllAvailable.context.meterFormulaRevisionId,
          }
        : requestedQuery;
      const resolution = await resolveProjectAnalysis({
        metadataStore: context.metadataStore,
        dataGateway: context.dataGateway,
        user,
        workspaceId: context.workspaceId,
        request: analysisRequest,
        bypassCache: body.bypassCache === true,
      });
      return {
        status: 200,
        body: createSuccessResult(toProjectOverviewReadModel(resolution)),
      };
    }
    if (segments[0] === "analysis"
      && segments[1] === "daily-usage-anomaly-detail"
      && request.method === "POST") {
      const body = requireRecord(await readJsonBody(request));
      const resolution = await resolveProjectAnalysis({
        metadataStore: context.metadataStore,
        dataGateway: context.dataGateway,
        user,
        workspaceId: context.workspaceId,
        request: parseQueryContextRequest(body),
      });
      return {
        status: 200,
        body: createSuccessResult(resolveProjectOverviewDailyUsageAnomalyDetail(resolution, {
          expectedDataSnapshotId: requireNonEmptyString(
            body.expectedDataSnapshotId,
            "ENERGYIQ_DAILY_USAGE_ANOMALY_DETAIL_SNAPSHOT_REQUIRED",
          ),
          expectedProjectReleaseId: requireNonEmptyString(
            body.expectedProjectReleaseId,
            "ENERGYIQ_DAILY_USAGE_ANOMALY_DETAIL_RELEASE_REQUIRED",
          ),
          bundleId: requireNonEmptyString(
            body.bundleId,
            "ENERGYIQ_DAILY_USAGE_ANOMALY_DETAIL_BUNDLE_REQUIRED",
          ),
          incidentId: requireNonEmptyString(
            body.incidentId,
            "ENERGYIQ_DAILY_USAGE_ANOMALY_DETAIL_INCIDENT_REQUIRED",
          ),
        })),
      };
    }
    if (segments[0] === "projects" && segments[2] === "overview-minimum" && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const projection = await (dependencies.readCurrentOverviewProjection
        ?? DEFAULT_ENERGY_API_DEPENDENCIES.readCurrentOverviewProjection!)({
        metadataStore: context.metadataStore,
        dataGateway: context.dataGateway,
        user,
        workspaceId: context.workspaceId,
        projectId,
      });
      const minimum = projectOverviewMinimumFromMaterializedProjection({
        metadataStore: context.metadataStore,
        resolution: projection.resolution,
      });
      return {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
        body: createSuccessResult(minimum),
      };
    }
    if (segments[0] === "projects" && segments[2] === "hierarchy" && request.method === "GET") {
      const projectId = decodeURIComponent(segments[1] ?? "");
      const access = resolveEnergyAccessContext({
        metadataStore: context.metadataStore,
        user,
        requestedWorkspaceId: context.workspaceId,
      });
      const accessibleProject = access.projects.find((project) => project.id === projectId);
      if (!accessibleProject || accessibleProject.workspaceId !== access.activeWorkspaceId) {
        throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
      }
      if (accessibleProject.status !== "published" && access.role !== "admin") {
        throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
      }
      return await withEnergyProjectPublicationReadLock({
        metadataStore: context.metadataStore,
        workspaceId: accessibleProject.workspaceId,
        projectId,
      }, async () => {
        const project = context.metadataStore.energyIq.getProject(projectId);
        const templateRevision = context.metadataStore.energyIq.templates.getLatestProjectRevision(projectId);
        const hierarchyRevisionId = templateRevision?.hierarchy_revision_id ?? project.hierarchy_revision_id;
        const hierarchyRevision = context.metadataStore.energyIq.projectSetup.listHierarchyRevisions(projectId)
          .find((revision) => revision.id === hierarchyRevisionId);
        if (!hierarchyRevision) {
          throw new Error(`ENERGYIQ_PUBLISHED_HIERARCHY_REVISION_REQUIRED:${hierarchyRevisionId}`);
        }
        const document = JSON.parse(hierarchyRevision.snapshot_json) as EnergyIqProjectSetupDocument;
        return {
          status: 200,
          body: createSuccessResult({
            project: { ...project, hierarchy_revision_id: hierarchyRevisionId },
            tiers: document.tiers,
            electricityMeters: projectExplorerMeters({
              document,
              scopeIds: new Set([project.root_scope_id, ...document.nodes.map(node => node.id)]),
              resource: "electricity",
              officialMeterIds: new Set(),
            }),
            nodes: resolveEnergyPublishedHierarchyNodes(
              context.metadataStore,
              projectId,
              hierarchyRevisionId,
            ),
          }),
        };
      });
    }
    return {
      status: 404,
      body: createErrorResult("RESOURCE_NOT_FOUND", "EnergyIQ endpoint not found.")
    };
  } catch (error) {
    if (error instanceof AuthError) {
      return {
        status: error.status,
        body: createErrorResult(error.code as AppErrorCode, error.message)
      };
    }
    return toEnergyApiErrorResponse(error);
  }
};

const resolvePreschoolHtmlAiSlotId = (value: string | null): PreschoolHtmlAiSlotId | undefined => {
  if (!value?.trim()) return undefined;
  const slotId = PRESCHOOL_HTML_AI_SLOT_IDS.find((candidate) => candidate === value);
  if (!slotId) throw new Error("PRESCHOOL_HTML_AI_SLOT_TARGET_INVALID");
  return slotId;
};

export const toEnergyApiErrorResponse = (error: unknown): ConfigApiResponse => {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.match(/ENERGYIQ_[A-Z0-9_]+(?::[^\s]+)?/)?.[0] ?? rawMessage;
  const forbidden = message.includes("FORBIDDEN") || message.includes("ADMIN_REQUIRED");
  const notFound = message.includes("NOT_FOUND");
  const conflict = message.includes("CONFLICT")
    || message === "ENERGYIQ_ADDITIONAL_ARTIFACT_NOT_CURRENT"
    || message === "ENERGYIQ_SOURCE_MANIFEST_NOT_CONFIRMED"
    || message === "ENERGYIQ_SOURCE_MANIFEST_MISMATCH"
    || message.startsWith("ENERGYIQ_IMPORT_BATCH_NOT_PINNED")
    || message.startsWith("ENERGYIQ_SOURCE_SYNC_IN_PROGRESS:")
    || message.startsWith("ENERGYIQ_SOURCE_SYNC_NOT_RUNNING:")
    || message.startsWith("ENERGYIQ_IMPORT_MATERIALIZATION_NOT_READY:")
    || message.startsWith("ENERGYIQ_SNAPSHOT_STALE")
    || message.startsWith("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE")
    || message === "ENERGYIQ_ANALYSIS_WINDOW_DATA_UNAVAILABLE"
    || message === "ENERGYIQ_TEMPLATE_CHANGE_BASE_REVISION_STALE"
    || message === "ENERGYIQ_DATA_SNAPSHOT_MISMATCH"
    || message === "ENERGYIQ_PROJECT_RELEASE_MISMATCH"
    || message === "ENERGYIQ_SESSION_FORK_SOURCE_CONTEXT_UNAVAILABLE"
    || message === "ENERGYIQ_SESSION_FORK_WORKSPACE_MISMATCH"
    || message === "ENERGYIQ_SESSION_FORK_PROJECT_MISMATCH"
    || message === "ENERGYIQ_SESSION_FORK_RUN_MISMATCH"
    || message === "ENERGYIQ_SESSION_FORK_SOURCE_CONTEXT_MISMATCH"
    || message.startsWith("ENERGYIQ_PUBLISHED_CONTEXT_CONFLICT:")
    || message === "ENERGYIQ_OVERVIEW_PROJECTION_NOT_MATERIALIZED"
    || message === "ENERGYIQ_OVERVIEW_PROJECTION_REF_MISMATCH"
    || message === "ENERGYIQ_OVERVIEW_PROJECTION_STALE"
    || message === "ENERGYIQ_OVERVIEW_PROJECTION_NOT_READY"
    || message === "ENERGYIQ_PROJECT_DATA_PUBLICATION_RECOVERY_REQUIRED"
    || message.startsWith("ENERGYIQ_OVERVIEW_RULE_REQUIRED:")
    || message.startsWith("ENERGYIQ_OVERVIEW_CALENDAR_LOOKBACK_REQUIRED:")
    || message.startsWith("ENERGYIQ_DATA_SNAPSHOT_IMMUTABLE_CONFLICT:")
    || message.startsWith("ENERGYIQ_PROJECT_DATA_NOT_READY")
    || message === "ENERGYIQ_AI_DISABLED"
    || message === "ENERGYIQ_AI_LIMIT_REACHED"
    || message === "ENERGYIQ_AI_MODEL_UNAVAILABLE";
  const invalid = message.includes("INVALID")
    || message.includes("REQUIRED")
    || message.includes("EXCEL_EMPTY")
    || message.includes("NOT_CONFIRMED")
    || message === "ENERGYIQ_TUYA_PROJECT_UNSUPPORTED"
    || message === "ENERGYIQ_AI_SLOT_PRESENTATION_UNSUPPORTED"
    || message === "ENERGYIQ_TUYA_DEVICE_BINDINGS_SERVER_MANAGED"
    || message === "ENERGYIQ_TUYA_CONNECTOR_NOT_CONFIGURED"
    || message.startsWith("ENERGYIQ_LIVE_")
    || message.startsWith("ENERGYIQ_TARIFF_")
    || message.startsWith("ENERGYIQ_OPERATING_")
    || message === "ENERGYIQ_METRIC_REVISION_NOT_FOUND"
    || message === "ENERGYIQ_ANALYSIS_WINDOW_AMBIGUOUS"
    || message === "ENERGYIQ_RULE_REVISION_NOT_FOUND"
    || message.startsWith("ENERGYIQ_PORTFOLIO_")
    || message.startsWith("ENERGYIQ_BUDGET_")
    || message.startsWith("ENERGYIQ_EMISSION_FACTOR_")
    || message.startsWith("ENERGYIQ_OVERNIGHT_")
    || message.startsWith("ENERGYIQ_REPORT_SCHEDULE_")
    || message.startsWith("ENERGYIQ_AI_FEEDBACK_")
    || message === "ENERGYIQ_AI_LIMIT_INVALID"
    || message === "ENERGYIQ_AI_MODEL_INVALID";
  const code: AppErrorCode = forbidden
    ? "FORBIDDEN"
    : notFound
      ? "RESOURCE_NOT_FOUND"
    : conflict
      ? "CONFLICT"
      : invalid
        ? "BAD_REQUEST"
        : "INTERNAL_ERROR";
  return {
    status: forbidden ? 403 : notFound ? 404 : conflict ? 409 : invalid ? 400 : 500,
    body: createErrorResult(code, message),
  };
};

const requireProjectOverviewReleaseRules = (
  context: Required<ConfigApiContext>,
  projectId: string,
  user: UserRecord,
  dependencies: EnergyApiDependencies,
): Promise<void> => {
  const profile = resolveProjectOverviewProfile(context.metadataStore, projectId);
  if (profile?.rendererKey !== "ngee-ann-overview") return Promise.resolve();
  const selectedRuleRevisionIds = context.metadataStore.energyIq.rules
    .getProjectConfig(projectId).selected_rule_revision_ids;
  if (!selectedRuleRevisionIds.includes(NGEE_ANN_DAILY_ANOMALY_RULE_REVISION_ID)) {
    throw new Error(
      `ENERGYIQ_OVERVIEW_RULE_REQUIRED:${NGEE_ANN_DAILY_ANOMALY_RULE_REVISION_ID}`,
    );
  }
  return requireProjectOverviewCalendarLookback(
    context,
    projectId,
    user,
    profile.rendererKey,
    dependencies,
  );
};

const requireProjectOverviewCalendarLookback = async (
  context: Required<ConfigApiContext>,
  projectId: string,
  user: UserRecord,
  rendererKey: string,
  dependencies: EnergyApiDependencies,
): Promise<void> => {
  const anomalyRule = context.metadataStore.energyIq.rules.listRevisions()
    .find((rule) => rule.revision_id === NGEE_ANN_DAILY_ANOMALY_RULE_REVISION_ID);
  if (!anomalyRule) {
    throw new Error(`ENERGYIQ_RULE_REVISION_NOT_FOUND:${NGEE_ANN_DAILY_ANOMALY_RULE_REVISION_ID}`);
  }
  const project = context.metadataStore.energyIq.getProject(projectId);
  const queryContext = resolveEnergyQueryContext({
    metadataStore: context.metadataStore,
    user,
    workspaceId: project.workspace_id,
    request: {
      projectId,
      scopeId: project.root_scope_id,
      resource: "electricity",
      analysisWindow: "current-month-to-date",
    },
  });
  const selected = await dependencies.selectCurrentOverviewPeriod({
    metadataStore: context.metadataStore,
    dataGateway: context.dataGateway,
    userId: user.id,
    context: queryContext,
    periodBasis: "calendar_month_to_date",
  });
  const requirement = resolveOverviewCalendarLookbackRequirement({
    rendererKey,
    overviewPeriodLocalFrom: selected.period.localFrom,
    anomalyRule,
  });
  if (!requirement) return;
  const calendarVersion = context.metadataStore.energyIq.operationalPolicy
    .getActivePolicyVersions(projectId).business_calendar_version;
  if (!calendarVersion) {
    throw new Error(
      `ENERGYIQ_OVERVIEW_CALENDAR_LOOKBACK_REQUIRED:${requirement.requiredLocalFrom}:unconfigured`,
    );
  }
  const calendar = context.metadataStore.energyIq.operationalPolicy
    .getOperatingCalendar(calendarVersion);
  if (operatingCalendarCoversOverviewLookback({
    calendar,
    rootScopeId: project.root_scope_id,
    requiredLocalFrom: requirement.requiredLocalFrom,
    overviewPeriodLocalFrom: selected.period.localFrom,
  })) return;
  throw new Error(
    `ENERGYIQ_OVERVIEW_CALENDAR_LOOKBACK_REQUIRED:${requirement.requiredLocalFrom}:${calendarVersion}`,
  );
};

const MINIMUM_SAVED_ANALYSIS_COVERAGE_PCT = 95;

const createOperationalPolicyConfiguration = (
  context: Required<ConfigApiContext>,
  projectId: string,
) => {
  const project = context.metadataStore.energyIq.getProject(projectId);
  const binding = context.metadataStore.energyIq.operationalPolicy.getActivePolicyVersions(projectId);
  const publishedRevision = context.metadataStore.energyIq.templates.getLatestProjectRevision(projectId);
  return {
    projectId,
    timezone: project.timezone,
    published: {
      tariff_schedule_version: publishedRevision?.tariff_schedule_version ?? project.tariff_schedule_version,
      business_calendar_version: publishedRevision?.business_calendar_version ?? project.business_calendar_version,
      ...(publishedRevision ? { template_revision_id: publishedRevision.revision_id } : {}),
    },
    pending: {
      tariff_schedule_version: binding.tariff_schedule_version ?? project.tariff_schedule_version,
      business_calendar_version: binding.business_calendar_version ?? project.business_calendar_version,
    },
    tariffRevisions: context.metadataStore.energyIq.operationalPolicy.listTariffSchedules(projectId),
    operatingCalendarRevisions: context.metadataStore.energyIq.operationalPolicy.listOperatingCalendars(projectId),
    hasUnpublishedChanges: project.has_unpublished_changes,
  };
};

const requireDecisionGradeCoverage = (analysis: EnergyScopeAnalysis): void => {
  if (analysis.dataHealth.coveragePct < MINIMUM_SAVED_ANALYSIS_COVERAGE_PCT) {
    throw new Error("ENERGYIQ_DECISION_COVERAGE_REQUIRED");
  }
};

const requireStringArray = (value: unknown, code: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(code);
  }
  return value.map((item) => item.trim()).filter(Boolean);
};

const toEnergyImportBatchDto = (
  batch: EnergyIqImportBatchRecord,
) => ({
  id: batch.id,
  projectId: batch.project_id,
  sourceKind: batch.source_kind,
  sourceSha256: batch.source_sha256,
  filename: batch.filename,
  status: batch.status,
  inspection: JSON.parse(batch.inspection_json) as unknown,
  ...(batch.materialization_json
    ? { materialization: JSON.parse(batch.materialization_json) as unknown }
    : {}),
  ...(batch.materialized_at ? { materializedAt: batch.materialized_at } : {}),
  createdAt: batch.created_at,
});

const toEnergyDataSnapshotDto = (snapshot: EnergyIqDataSnapshotRecord) => ({
  id: snapshot.id,
  projectId: snapshot.project_id,
  manifest: JSON.parse(snapshot.manifest_json) as unknown,
  audit: JSON.parse(snapshot.audit_json) as unknown,
  createdAt: snapshot.created_at,
});

const toEnergySourceSyncRunDto = (run: EnergyIqSourceSyncRunRecord) => ({
  id: run.id,
  projectId: run.project_id,
  sourceKind: run.source_kind,
  trigger: run.trigger,
  status: run.status,
  windowStart: new Date(run.window_start_ms).toISOString(),
  windowEnd: new Date(run.window_end_ms).toISOString(),
  ...(run.import_batch_id ? { importBatchId: run.import_batch_id } : {}),
  ...(run.data_snapshot_id ? { dataSnapshotId: run.data_snapshot_id } : {}),
  ...(run.error_code ? { errorCode: run.error_code } : {}),
  startedAt: run.started_at,
  ...(run.completed_at ? { completedAt: run.completed_at } : {}),
});

/** Each meter's name as people gave it (the panel label is the fallback), its location and, if someone said so, why it is not in use. */
const readPublishedMeterDetails = (metadataStore: Required<ConfigApiContext>["metadataStore"], projectId: string, hierarchyRevisionId: string): Map<string, { name: string; location?: string; notInUse?: string; offWithLights?: true }> => {
  const revision = metadataStore.energyIq.projectSetup.listHierarchyRevisions(projectId).find((candidate: { id: string }) => candidate.id === hierarchyRevisionId);
  if (!revision) return new Map();
  const document = JSON.parse(revision.snapshot_json) as {
    nodes?: Array<{ id: string; name: string }>;
    meter_mapping?: { rows?: Array<{ id: string; display_name?: string; source_label?: string; scope_id?: string; navigation_scope_id?: string; presentation?: { device_name?: string; short_name?: string; not_in_use?: string; off_with_lights?: string } }> };
  };
  const nodeNames = new Map((document.nodes ?? []).map((node) => [node.id, node.name]));
  return new Map((document.meter_mapping?.rows ?? []).map((row) => {
    const location = nodeNames.get(row.navigation_scope_id ?? row.scope_id ?? "");
    return [row.id, {
      name: row.presentation?.short_name?.trim() || row.presentation?.device_name || row.display_name || row.source_label || row.id,
      ...(location ? { location } : {}),
      ...(row.presentation?.not_in_use ? { notInUse: row.presentation.not_in_use } : {}),
      ...(row.presentation?.off_with_lights ? { offWithLights: true as const } : {}),
    }];
  }));
};


const createTuyaSyncStatus = async (
  context: Required<ConfigApiContext>,
  connector: EnergyTuyaProjectConnector,
) => {
  const projectId = connector.projectId;
  const initialProject = context.metadataStore.energyIq.getProject(projectId);
  return withEnergyProjectPublicationReadLock({
    metadataStore: context.metadataStore,
    workspaceId: initialProject.workspace_id,
    projectId,
  }, async () => {
  const state = context.metadataStore.energyIq.sourceSync.findState({
    project_id: projectId,
    source_kind: "tuya",
  });
  const runs = context.metadataStore.energyIq.sourceSync.listRuns({
    project_id: projectId,
    source_kind: "tuya",
    limit: 10,
  });
  const latestCompleteDayEnd = resolveLatestCompleteSingaporeDayEnd(Date.now());
  const localHour = connector.schedule?.localHour ?? parseTuyaSyncLocalHour(process.env.ENERGYIQ_TUYA_SYNC_LOCAL_HOUR);
  const snapshot = context.metadataStore.energyIq.findCurrentDataSnapshot(projectId);
  const project = context.metadataStore.energyIq.getProject(projectId);
  const meterDataHealth = snapshot
    ? await readEnergyMeterDataHealth({
      metadataStore: context.metadataStore,
      workspaceId: project.workspace_id,
      projectId,
      dataSnapshotId: snapshot.id,
      resource: "electricity",
      meterPoints: connector.meterPoints,
    })
    : connector.meterPoints.map((meterPoint) => ({
      ...meterPoint,
      status: "no_readings" as const,
      cumulativeReadingCount: 0,
      intervalFactCount: 0,
    }));
  const silentSourceLabels = meterDataHealth
    .filter((meterPoint) => meterPoint.status === "no_readings")
    .map((meterPoint) => meterPoint.sourceLabel);
  const insufficientHistorySourceLabels = meterDataHealth
    .filter((meterPoint) => meterPoint.status === "insufficient_history")
    .map((meterPoint) => meterPoint.sourceLabel);
  const meterDataHealthSummary = meterDataHealth.reduce((summary, meterPoint) => {
    if (meterPoint.status === "usable") summary.usable += 1;
    else if (meterPoint.status === "insufficient_history") summary.insufficientHistory += 1;
    else summary.noReadings += 1;
    return summary;
  }, {
    total: meterDataHealth.length,
    usable: 0,
    insufficientHistory: 0,
    noReadings: 0,
  });
  const freshness = state?.watermark_ms === undefined
    ? "never_succeeded"
    : state.watermark_ms >= latestCompleteDayEnd
      ? "current"
      : "stale";
  return {
    projectId,
    sourceKind: "tuya" as const,
    scheduler: {
      enabled: connector.schedule?.enabled
        ?? process.env.ENERGYIQ_TUYA_SYNC_ENABLED?.trim().toLocaleLowerCase() === "true",
      cadence: "daily" as const,
      timezone: "Asia/Singapore" as const,
      localHour,
      nextRunAt: new Date(resolveNextSingaporeLocalHour(Date.now(), localHour)).toISOString(),
    },
    credentialsConfigured: Boolean(connector.credentials) || Boolean(
      process.env.ENERGYIQ_TUYA_ACCESS_ID?.trim() && process.env.ENERGYIQ_TUYA_ACCESS_SECRET?.trim(),
    ),
    connectivityStatus: "unknown" as const,
    freshness,
    latestCompleteDayEnd: new Date(latestCompleteDayEnd).toISOString(),
    ...(state?.watermark_ms === undefined ? {} : { watermark: new Date(state.watermark_ms).toISOString() }),
    ...(state?.last_success_at ? { lastSuccessAt: state.last_success_at } : {}),
    ...(state?.last_failure_at ? { lastFailureAt: state.last_failure_at } : {}),
    ...(state?.last_error_code ? { lastErrorCode: state.last_error_code } : {}),
    ...(state?.last_import_batch_id ? { lastImportBatchId: state.last_import_batch_id } : {}),
    ...(state?.last_data_snapshot_id ? { lastDataSnapshotId: state.last_data_snapshot_id } : {}),
    activeSourceCount: state?.active_source_sha256.length ?? 0,
    silentSourceLabels,
    insufficientHistorySourceLabels,
    meterDataHealthSummary,
    meterDataHealth,
    recentRuns: runs.map(toEnergySourceSyncRunDto),
  };
  });
};

const parseTuyaSyncLocalHour = (value: string | undefined): number => {
  if (!value?.trim()) return 2;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 23 ? parsed : 2;
};

const createProjectDataReadiness = (
  context: Required<ConfigApiContext>,
  projectId: string,
  document: EnergyIqProjectSetupDocument,
): Promise<ReturnType<typeof resolveEnergyIqProjectDataReadiness>> => {
  return createProjectDataReadinessAsync(context, projectId, document);
};

/**
 * The materializer keeps a batch whose meter names alone changed since it was read, because names never decide a
 * reading; batches read before and after a rename then carry different mapping fingerprints. Readiness must agree,
 * or one rename leaves the setup unable to go live: so a mapping mismatch where every active batch is current for
 * the materializer is not a reason to block. Any other reason still stands.
 */
export const withLabelOnlyMappingChangesAccepted = (
  context: Required<ConfigApiContext>,
  projectId: string,
  readiness: ReturnType<typeof resolveEnergyIqProjectDataReadiness>,
  batches: EnergyIqImportBatchRecord[],
  document: EnergyIqProjectSetupDocument,
): ReturnType<typeof resolveEnergyIqProjectDataReadiness> => {
  if (!readiness.blockingReasons.includes("SNAPSHOT_MAPPING_MISMATCH")) return readiness;
  let mappingsByFingerprint: Map<string, NonNullable<EnergyIqProjectSetupDocument["meter_mapping"]>> | undefined;
  const resolveMappingByFingerprint = (fingerprint: string) => {
    mappingsByFingerprint ??= new Map(context.metadataStore.energyIq.projectSetup.listHierarchyRevisions(projectId).flatMap((revision) => {
      try {
        const mapping = (JSON.parse(revision.snapshot_json) as EnergyIqProjectSetupDocument).meter_mapping;
        return mapping ? [[fingerprintEnergyIqMeterMapping(mapping), mapping] as const] : [];
      } catch {
        return [];
      }
    }));
    return mappingsByFingerprint.get(fingerprint);
  };
  const materialized = activeEnergyIqImportBatches(batches, document).filter((batch) => batch.status === "materialized");
  const allCurrent = materialized.length > 0 && materialized.every((batch) => isEnergyImportMaterializationCurrent({
    batch,
    document,
    timezone: document.project.timezone,
    resolveMappingByFingerprint,
  }));
  if (!allCurrent) return readiness;
  const blockingReasons = readiness.blockingReasons.filter((reason) => reason !== "SNAPSHOT_MAPPING_MISMATCH");
  return { ...readiness, blockingReasons, ready: blockingReasons.length === 0, status: blockingReasons.length === 0 ? "ready" : "blocked" };
};

const createProjectDataReadinessAsync = async (
  context: Required<ConfigApiContext>,
  projectId: string,
  document: EnergyIqProjectSetupDocument,
): Promise<ReturnType<typeof resolveEnergyIqProjectDataReadiness>> => {
  const project = context.metadataStore.energyIq.getProject(projectId);
  const batches = context.metadataStore.energyIq.listImportBatches(projectId);
  const snapshot = context.metadataStore.energyIq.findCurrentDataSnapshot(projectId);
  const runtimeState = context.metadataStore.energyIq.sourceSync.findState({
    project_id: projectId,
    source_kind: "tuya",
  });
  const effectiveDocument = runtimeState?.active_source_sha256.length
    ? {
      ...document,
      source_manifest: createEnergyIqSourceManifest(runtimeState.active_source_sha256, true),
    }
    : document;
  const strictReadiness = resolveEnergyIqProjectDataReadiness({
    project,
    batches,
    document: effectiveDocument,
    ...(snapshot ? { snapshot } : {}),
    expectedMaterializerContractVersion: [
      ENERGY_EXCEL_MATERIALIZER_CONTRACT_VERSION,
      ...ENERGY_EXCEL_HISTORICAL_MATERIALIZER_CONTRACT_VERSIONS,
      ENERGY_EXCEL_INTERVAL_MATRIX_MATERIALIZER_CONTRACT_VERSION,
      ENERGY_TUYA_MATERIALIZER_CONTRACT_VERSION,
    ],
    expectedFactWriterContractVersion: [
      ENERGY_FACT_WRITER_CONTRACT_VERSION,
      ...ENERGY_FACT_WRITER_HISTORICAL_CONTRACT_VERSIONS,
    ],
  });
  const readiness = withLabelOnlyMappingChangesAccepted(context, projectId, strictReadiness, batches, effectiveDocument);
  if (!readiness.requiresFormalData || !snapshot || snapshot.id !== project.data_snapshot_id) {
    return readiness;
  }
  let factStateReason: "SNAPSHOT_FACT_STATE_STALE" | "SNAPSHOT_FACT_STATE_UNAVAILABLE" | undefined;
  try {
    await assertEnergyCurrentSnapshotFacts({
      metadataStore: context.metadataStore,
      workspaceId: project.workspace_id,
      projectId,
      dataSnapshotId: snapshot.id,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ENERGYIQ_SNAPSHOT_STALE")) factStateReason = "SNAPSHOT_FACT_STATE_STALE";
    else if (message.includes("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE")) {
      factStateReason = "SNAPSHOT_FACT_STATE_UNAVAILABLE";
    } else {
      throw error;
    }
  }
  if (!factStateReason) return readiness;
  return {
    ...readiness,
    status: "blocked",
    ready: false,
    blockingReasons: [...new Set([...readiness.blockingReasons, factStateReason])],
  };
};

export const requireEnergyImportMaterializationPreconditions = (
  batches: EnergyIqImportBatchRecord[],
  document: EnergyIqProjectSetupDocument,
): void => {
  const reasons = resolveEnergyIqMaterializationBlockingReasons({ batches, document });
  if (reasons.length > 0) {
    throw new Error(`ENERGYIQ_IMPORT_MATERIALIZATION_NOT_READY:${reasons.join(",")}`);
  }
};

const toEnergySavedAnalysisSummary = (record: EnergyIqSavedAnalysisRecord) => ({
  id: record.id,
  seriesId: record.series_id,
  sequence: record.sequence,
  projectId: record.project_id,
  scopeId: record.scope_id,
  scopeName: record.scope_name,
  resource: record.resource,
  title: record.title,
  templateRevisionId: record.template_revision_id,
  dataSnapshotId: record.data_snapshot_id,
  ...(record.rerun_of_id ? { rerunOfId: record.rerun_of_id } : {}),
  createdBy: record.created_by,
  createdAt: record.created_at,
});

const toEnergySavedAnalysisDetail = (
  record: EnergyIqSavedAnalysisRecord,
  templateRevision: EnergyIqTemplateRevisionRecord,
  context: Required<ConfigApiContext>,
) => {
  const snapshot = parseSavedAnalysisSnapshot(record);
  const viewState = parseStoredSavedAnalysisViewState(record);
  const aiArtifact = snapshot ? parseStoredSavedAnalysisAiArtifact(record, snapshot) : undefined;
  return {
    ...toEnergySavedAnalysisSummary(record),
    query: parseSavedAnalysisQuery(record),
    analysis: JSON.parse(record.analysis_json) as unknown,
    ...(snapshot ? { snapshot } : {}),
    ...(viewState ? { viewState } : {}),
    ...(aiArtifact ? { aiArtifact } : {}),
    templateRevision,
    catalog: context.metadataStore.energyIq.templates.listComponentRevisions(),
  };
};

const toEnergySavedOverviewComparisonCandidate = (
  record: EnergyIqSavedAnalysisRecord,
) => {
  const snapshot = parseSavedAnalysisSnapshot(record);
  if (!snapshot) return null;
  const aiArtifact = parseStoredSavedAnalysisAiArtifact(record, snapshot);
  return {
    ...toEnergySavedAnalysisSummary(record),
    analysis: { summary: snapshot.analysis.summary },
    snapshot: {
      context: snapshot.context,
      dataSnapshot: snapshot.dataSnapshot,
      projectRelease: { id: snapshot.projectRelease.id },
      recipe: snapshot.recipe,
      renderer: snapshot.renderer,
      ...(snapshot.reportTimeContext ? { reportTimeContext: snapshot.reportTimeContext } : {}),
    },
    ...(aiArtifact ? { aiArtifact } : {}),
  };
};

const requireSavedAnalysisForProject = (
  context: Required<ConfigApiContext>,
  projectId: string,
  analysisId: string,
): EnergyIqSavedAnalysisRecord => {
  const record = context.metadataStore.energyIq.savedAnalyses.get(analysisId);
  if (record.project_id !== projectId) throw new Error("ENERGYIQ_SAVED_ANALYSIS_FORBIDDEN");
  return record;
};

const requireSavedAnalysisTemplateRevision = (
  context: Required<ConfigApiContext>,
  record: EnergyIqSavedAnalysisRecord,
) => {
  const revision = context.metadataStore.energyIq.templates
    .listProjectRevisions(record.project_id)
    .find((candidate) => candidate.revision_id === record.template_revision_id);
  if (!revision) throw new Error("ENERGYIQ_TEMPLATE_REVISION_NOT_FOUND");
  return revision;
};

const requireSnapshotTemplateRevision = (
  context: Required<ConfigApiContext>,
  snapshot: ProjectAnalysisSnapshot,
): EnergyIqTemplateRevisionRecord => {
  const revisionId = snapshot.projectRelease.templateRevisionId;
  if (!revisionId) throw new Error("ENERGYIQ_TEMPLATE_REVISION_REQUIRED");
  const revision = context.metadataStore.energyIq.templates
    .listProjectRevisions(snapshot.context.projectId)
    .find((candidate) => candidate.revision_id === revisionId);
  if (!revision) throw new Error("ENERGYIQ_TEMPLATE_REVISION_NOT_FOUND");
  return revision;
};

const parseSavedAnalysisQuery = (record: EnergyIqSavedAnalysisRecord): EnergyQueryContextRequest => {
  try {
    return parseQueryContextRequest(JSON.parse(record.query_json) as unknown);
  } catch {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_QUERY_INVALID");
  }
};

const toOverviewAiArtifactDto = (artifact: EnergyIqOverviewAiArtifactRecord): Record<string, unknown> => ({
  id: artifact.id,
  status: artifact.status,
  dataSnapshotId: artifact.data_snapshot_id,
  projectReleaseId: artifact.project_release_id,
  modelProfileId: artifact.model_profile_id,
  modelProfileRevision: artifact.model_profile_revision,
  attemptCount: artifact.attempt_count,
  ...(artifact.run_id ? { runId: artifact.run_id } : {}),
  ...(artifact.completed_at ? { completedAt: artifact.completed_at } : {}),
  ...(artifact.error_code ? { errorCode: artifact.error_code } : {}),
  ...(artifact.result_json ? { result: customerVisibleOverviewAiResult(JSON.parse(artifact.result_json) as unknown) } : {}),
});

const toPreschoolOverviewAiReadModelDto = (
  readModel: PreschoolOverviewAiReadModel,
): Record<string, unknown> => ({
  status: "available",
  dataSnapshotId: readModel.binding.dataSnapshotId,
  projectReleaseId: readModel.binding.projectReleaseId,
  modelProfileId: readModel.binding.modelProfileId,
  modelProfileRevision: readModel.binding.modelProfileRevision,
  result: readModel.autonomous === undefined
    ? readModel
    : { ...readModel, autonomous: customerVisibleOverviewAiResult(readModel.autonomous) },
});

const toOverviewAiWorkflowDto = (
  value: PreschoolOverviewAiReadModel | EnergyIqOverviewAiArtifactRecord,
): Record<string, unknown> => "binding" in value
  ? toPreschoolOverviewAiReadModelDto(value)
  : toOverviewAiArtifactDto(value);

const schedulePreschoolHtmlAiSlotsAfterProjectMutation = (input: {
  context: Required<ConfigApiContext>;
  identity: EnergyIqOverviewAiArtifactIdentity;
  snapshot: ProjectAnalysisSnapshot;
  user: UserRecord;
  operation: "materialization" | "Project publish";
}): void => {
  if (!input.context.preschoolHtmlAiSlotWorkflow) return;
  void Promise.resolve().then(() => input.context.preschoolHtmlAiSlotWorkflow.execute({
    identity: input.identity,
    user: input.user,
    snapshot: input.snapshot,
  })).catch((error) => {
    console.warn(`[energyiq] failed to generate Preschool HTML AI Slots after ${input.operation}`, error);
  });
};

const generateOverviewAiAfterProjectMutation = async (input: {
  context: Required<ConfigApiContext>;
  projectId: string;
  user: UserRecord;
  operation: "materialization" | "Project publish";
  htmlSlotSnapshot?: ProjectAnalysisSnapshot;
}): Promise<Record<string, unknown>> => {
  const project = input.context.metadataStore.energyIq.getProject(input.projectId);
  const profile = resolveProjectOverviewProfile(input.context.metadataStore, project.id);
  if (profile?.rendererKey === "preschool-overview") {
    let delivery: Record<string, unknown> = {};
    try {
      const identity = await input.context.overviewAiWorkflow.resolveCurrentIdentity({
        projectId: project.id,
        scopeId: project.root_scope_id,
        user: input.user,
      });
      const readModel = await input.context.overviewAiWorkflow.execute({
        identity,
        user: input.user,
        retry: false,
      });
      delivery = { overviewAi: toOverviewAiWorkflowDto(readModel) };
    } catch (error) {
      console.warn(`[energyiq] failed to generate Preschool Overview AI after ${input.operation}`, error);
    }
    if (input.htmlSlotSnapshot && input.context.preschoolHtmlAiSlotWorkflow) {
      try {
        const identity = input.context.preschoolHtmlAiSlotWorkflow.resolvePublishedIdentity({
          snapshot: input.htmlSlotSnapshot,
        });
        schedulePreschoolHtmlAiSlotsAfterProjectMutation({
          context: input.context,
          identity,
          snapshot: input.htmlSlotSnapshot,
          user: input.user,
          operation: input.operation,
        });
      } catch (error) {
        console.warn(`[energyiq] failed to generate Preschool HTML AI Slots after ${input.operation}`, error);
      }
    }
    return delivery;
  }

  try {
    const artifact = await queueCurrentProjectOverviewAiArtifact({
      metadataStore: input.context.metadataStore,
      dataGateway: input.context.dataGateway,
      projectId: project.id,
      user: input.user,
    });
    return artifact
      ? {
          overviewAiArtifact: {
            id: artifact.id,
            status: artifact.status,
            dataSnapshotId: artifact.data_snapshot_id,
          },
        }
      : {};
  } catch (error) {
    console.warn(`[energyiq] failed to queue Overview AI Artifact after ${input.operation}`, error);
    return {};
  }
};

const customerVisibleOverviewAiResult = (value: unknown): unknown => {
  if (!isRecord(value) || !isRecord(value.workflow) || !Array.isArray(value.workflow.editorTrace)) return value;
  const { editorTrace: _, ...workflow } = value.workflow;
  return { ...value, workflow };
};

const savedAnalysisRerunQuery = (
  query: EnergyQueryContextRequest,
): EnergyQueryContextRequest => {
  if (!query.analysisWindow) return query;
  const {
    from: _from,
    to: _to,
    expectedDataSnapshotId: _expectedDataSnapshotId,
    expectedProjectReleaseId: _expectedProjectReleaseId,
    ...semanticQuery
  } = query;
  return semanticQuery;
};

type SavedAnalysisViewState = {
  grain: "day" | "hour";
  comparison: "overlay" | "selected" | "average";
  category: "all" | "load" | "light";
};

const parseRequestedSavedAnalysisViewState = (value: unknown): SavedAnalysisViewState | undefined => {
  if (value === undefined) return undefined;
  return parseSavedAnalysisViewState(value);
};

const parseStoredSavedAnalysisViewState = (
  record: EnergyIqSavedAnalysisRecord,
): SavedAnalysisViewState | undefined => {
  if (!record.view_state_json) return undefined;
  try {
    return parseSavedAnalysisViewState(JSON.parse(record.view_state_json) as unknown);
  } catch {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_VIEW_STATE_INVALID");
  }
};

const parseSavedAnalysisViewState = (value: unknown): SavedAnalysisViewState => {
  if (!isRecord(value)) throw new Error("ENERGYIQ_SAVED_ANALYSIS_VIEW_STATE_INVALID");
  const { grain, comparison, category } = value;
  if ((grain !== "day" && grain !== "hour")
    || (comparison !== "overlay" && comparison !== "selected" && comparison !== "average")
    || (category !== "all" && category !== "load" && category !== "light")) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_VIEW_STATE_INVALID");
  }
  return { grain, comparison, category };
};

type SavedAnalysisAiLegacyArtifactInput = {
  contract: "energyiq-saved-ai-result@1";
  rendererKey: "ngee-ann-overview" | "preschool-overview";
  snapshotId: string;
  projectReleaseId: string;
  reportTimeBasis?: ReportTimeBasis;
  result: Record<string, unknown> & {
    status: "available";
    providerProfileId: string;
    runId: string;
    findings: Record<string, unknown>[];
  };
};

type SavedAnalysisAiSectionedArtifactInput = {
  contract: "energyiq-saved-ai-result@2";
  rendererKey: "preschool-overview";
  snapshotId: string;
  projectReleaseId: string;
  reportTimeBasis?: ReportTimeBasis;
  result: PreschoolOverviewAiReadModel;
};

type SavedAnalysisAiProjectArtifactInput = {
  contract: "energyiq-saved-ai-result@3";
  rendererKey: "ngee-ann-overview";
  snapshotId: string;
  projectReleaseId: string;
  reportTimeBasis?: ReportTimeBasis;
  result: ProjectOverviewAiReadModel;
};

type SavedAnalysisAiArtifactInput = SavedAnalysisAiLegacyArtifactInput
  | SavedAnalysisAiSectionedArtifactInput
  | SavedAnalysisAiProjectArtifactInput;

type SavedAnalysisAiArtifact = SavedAnalysisAiArtifactInput & {
  completedAt: string;
  runProvenance?: {
    modelProvider: string;
    modelName: string;
    requestFingerprint?: string;
    contextSha256: string;
  };
};

const parseRequestedSavedAnalysisAiArtifact = async (
  value: unknown,
  snapshot: ProjectAnalysisSnapshot,
  context: Required<ConfigApiContext>,
  user: UserRecord,
): Promise<SavedAnalysisAiArtifact | undefined> => {
  if (value === undefined) return undefined;
  let artifact = parseSavedAnalysisAiArtifactInput(value, snapshot);
  if (artifact.contract === "energyiq-saved-ai-result@2") {
    const baseIdentity = createOverviewAiArtifactIdentity({
      workspaceId: artifact.result.binding.workspaceId,
      projectId: artifact.result.binding.projectId,
      scopeId: artifact.result.binding.scopeId,
      dataSnapshotId: artifact.result.binding.dataSnapshotId,
      projectReleaseId: artifact.result.binding.projectReleaseId,
      analysisPeriodFrom: artifact.result.binding.analysisPeriod.from,
      analysisPeriodTo: artifact.result.binding.analysisPeriod.to,
      rendererKey: snapshot.renderer.key,
      rendererVersion: snapshot.renderer.version,
      modelProfileId: artifact.result.binding.modelProfileId,
      modelProfileRevision: artifact.result.binding.modelProfileRevision,
      ...(artifact.reportTimeBasis ? { reportTimeBasis: artifact.reportTimeBasis } : {}),
    });
    const sectionRevision = savedSectionContractRevision(artifact.result);
    const canonical = sectionRevision === "preschool-section-interpretation-v3"
      ? composePreschoolOverviewAiReadModelV3({ metadataStore: context.metadataStore, baseIdentity })
      : composePreschoolOverviewAiReadModel({
      metadataStore: context.metadataStore,
      baseIdentity,
    });
    if (!canonical || !isDeepStrictEqual(canonical, artifact.result)) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    artifact = { ...artifact, result: canonical };
  }
  if (artifact.contract === "energyiq-saved-ai-result@3") {
    const baseIdentity = createOverviewAiArtifactIdentity({
      workspaceId: artifact.result.binding.workspaceId,
      projectId: artifact.result.binding.projectId,
      scopeId: artifact.result.binding.scopeId,
      dataSnapshotId: artifact.result.binding.dataSnapshotId,
      projectReleaseId: artifact.result.binding.projectReleaseId,
      analysisPeriodFrom: artifact.result.binding.analysisPeriod.from,
      analysisPeriodTo: artifact.result.binding.analysisPeriod.to,
      rendererKey: snapshot.renderer.key,
      rendererVersion: snapshot.renderer.version,
      modelProfileId: artifact.result.binding.modelProfileId,
      modelProfileRevision: artifact.result.binding.modelProfileRevision,
      ...(artifact.reportTimeBasis ? { reportTimeBasis: artifact.reportTimeBasis } : {}),
    });
    const adapter = findProjectOverviewAiAdapter(
      context.projectOverviewAiAdapters,
      artifact.rendererKey,
      artifact.result.binding.projectId,
    );
    if (!adapter
      || !projectOverviewAiReadModelMatchesIdentity(artifact.result, baseIdentity)) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    const canonical = await adapter.readExact({ identity: baseIdentity, user });
    if (!canonical || !isDeepStrictEqual(canonical, artifact.result)) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    artifact = { ...artifact, result: canonical };
  }
  if (artifact.contract === "energyiq-saved-ai-result@1"
    && snapshot.renderer.key === "preschool-overview"
    && !isPreschoolAcceptedSavedResult(artifact.result, snapshot)) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  const runIds = savedAnalysisAiRunIds(artifact.result);
  const runs = runIds.map((runId) => {
    const run = artifact.contract === "energyiq-saved-ai-result@3"
      ? context.metadataStore.runs.findByProject({
          workspace_id: artifact.result.binding.workspaceId,
          project_id: artifact.result.binding.projectId,
          run_id: runId,
        })
      : context.metadataStore.runs.find({ user_id: user.id, run_id: runId });
    if (!run
      || run.status !== "completed"
      || !run.finished_at
      || !run.user_input.includes(artifact.snapshotId)
      || !run.user_input.includes(artifact.projectReleaseId)) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_RUN_INVALID");
    }
    return run;
  });
  const primaryRunId = primarySavedAnalysisAiRunId(artifact.result);
  const run = runs.find((candidate) => candidate.id === primaryRunId);
  if (!run?.finished_at) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_RUN_INVALID");
  return {
    ...artifact,
    completedAt: run.finished_at,
    runProvenance: {
      modelProvider: run.model_provider ?? "unrecorded",
      modelName: run.model_name ?? "unrecorded",
      ...(run.request_fingerprint ? { requestFingerprint: run.request_fingerprint } : {}),
      contextSha256: createHash("sha256").update(run.user_input).digest("hex"),
    },
  };
};

const parseStoredSavedAnalysisAiArtifact = (
  record: EnergyIqSavedAnalysisRecord,
  snapshot: ProjectAnalysisSnapshot,
): SavedAnalysisAiArtifact | undefined => {
  if (!record.ai_result_json) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(record.ai_result_json) as unknown;
  } catch {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  const artifact = parseSavedAnalysisAiArtifactInput(value, snapshot, {
    allowLegacyProjectEmptyWithoutRunId: true,
    allowMissingReportTimeBasis: true,
  });
  if (!isRecord(value) || typeof value.completedAt !== "string" || !Number.isFinite(Date.parse(value.completedAt))) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  const runProvenance = parseSavedAnalysisAiRunProvenance(value.runProvenance);
  return { ...artifact, completedAt: value.completedAt, ...(runProvenance ? { runProvenance } : {}) };
};

const parseSavedAnalysisAiRunProvenance = (
  value: unknown,
): NonNullable<SavedAnalysisAiArtifact["runProvenance"]> | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)
    || typeof value.modelProvider !== "string"
    || !value.modelProvider.trim()
    || typeof value.modelName !== "string"
    || !value.modelName.trim()
    || (value.requestFingerprint !== undefined && typeof value.requestFingerprint !== "string")
    || typeof value.contextSha256 !== "string"
    || !/^[a-f0-9]{64}$/u.test(value.contextSha256)) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  return value as NonNullable<SavedAnalysisAiArtifact["runProvenance"]>;
};

const parseSavedAnalysisAiArtifactInput = (
  value: unknown,
  snapshot: ProjectAnalysisSnapshot,
  options: {
    allowLegacyProjectEmptyWithoutRunId?: boolean;
    allowMissingReportTimeBasis?: boolean;
  } = {},
): SavedAnalysisAiArtifactInput => {
  requireSavedReportTimeBasis(value, snapshot, options.allowMissingReportTimeBasis === true);
  if (isRecord(value) && value.contract === "energyiq-saved-ai-result@2") {
    if (value.rendererKey !== "preschool-overview"
      || snapshot.renderer.key !== "preschool-overview"
      || value.snapshotId !== snapshot.dataSnapshot.id
      || value.projectReleaseId !== snapshot.projectRelease.id
      || !isPreschoolSectionedSavedResult(value.result, snapshot)) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    const artifact = value as unknown as SavedAnalysisAiSectionedArtifactInput;
    if (savedAnalysisAiRunIds(artifact.result).length === 0
      || JSON.stringify(artifact).length > 262_144) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    return artifact;
  }
  if (isRecord(value) && value.contract === "energyiq-saved-ai-result@3") {
    if (value.rendererKey !== "ngee-ann-overview"
      || snapshot.renderer.key !== "ngee-ann-overview"
      || value.snapshotId !== snapshot.dataSnapshot.id
      || value.projectReleaseId !== snapshot.projectRelease.id
      || !isNgeeAnnProjectSavedResult(
        value.result,
        snapshot,
        options.allowLegacyProjectEmptyWithoutRunId === true,
      )) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    const artifact = value as unknown as SavedAnalysisAiProjectArtifactInput;
    const hasProducedUnit = projectOverviewSavedUnits(artifact.result)
      .some((unit) => isRecord(unit) && (unit.status === "available" || unit.status === "empty"));
    if ((options.allowLegacyProjectEmptyWithoutRunId
        ? !hasProducedUnit
        : savedAnalysisAiRunIds(artifact.result).length === 0)
      || JSON.stringify(artifact).length > 262_144) {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    return artifact;
  }
  if (!isRecord(value)
    || value.contract !== "energyiq-saved-ai-result@1"
    || value.rendererKey !== snapshot.renderer.key
    || value.snapshotId !== snapshot.dataSnapshot.id
    || value.projectReleaseId !== snapshot.projectRelease.id
    || !isRecord(value.result)
    || value.result.status !== "available"
    || typeof value.result.providerProfileId !== "string"
    || !value.result.providerProfileId.trim()
    || typeof value.result.runId !== "string"
    || !value.result.runId.trim()
    || !Array.isArray(value.result.findings)
    || !value.result.findings.every((finding) => isRecord(finding)
      && isRecord(finding.evidence)
      && finding.evidence.snapshotId === snapshot.dataSnapshot.id)) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  if (snapshot.renderer.key === "ngee-ann-overview" && value.result.findings.length > 3) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  if (snapshot.renderer.key === "preschool-overview"
    && (value.result.packId !== "preschool-analysis-pack"
      || value.result.packRevision !== "v1"
      || (!isPreschoolAcceptedSavedResult(value.result, snapshot) && value.result.findings.length > 3))) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
  const input = value as SavedAnalysisAiLegacyArtifactInput;
  const artifact: SavedAnalysisAiLegacyArtifactInput = {
    ...input,
    result: {
      ...input.result,
      findings: input.result.findings.map(materializeSavedAiFinding),
    },
  };
  const serialized = JSON.stringify(artifact);
  if (serialized.length > 262_144) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_TOO_LARGE");
  return artifact;
};

const requireSavedReportTimeBasis = (
  value: unknown,
  snapshot: ProjectAnalysisSnapshot,
  allowMissing: boolean,
): void => {
  if (!isRecord(value)) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  const expected = snapshot.reportTimeContext
    ? reportTimeBasisFromContext(snapshot.reportTimeContext)
    : undefined;
  if (value.reportTimeBasis === undefined) {
    if (expected && !allowMissing && value.contract !== "energyiq-saved-ai-result@1") {
      throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
    }
    return;
  }
  if (!expected || !isDeepStrictEqual(value.reportTimeBasis, expected)) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  }
};

const savedAnalysisAiRunIds = (result: SavedAnalysisAiArtifactInput["result"]): string[] => {
  if (isPreschoolOverviewAiReadModel(result)) {
    return [...new Set([
      ...PRESCHOOL_SECTION_IDS.flatMap((sectionId) => {
        const unit = result.sections[sectionId];
        return unit.status === "available" || unit.status === "empty" ? [unit.result.runId] : [];
      }),
      ...(result.executive.status === "available" || result.executive.status === "empty"
        ? [result.executive.result.runId]
        : []),
    ])];
  }
  if (isProjectOverviewAiReadModel(result)) {
    return [...new Set(projectOverviewSavedUnits(result).flatMap((unit) => {
      if (!isRecord(unit)) return [];
      if (unit.status === "empty" && typeof unit.runId === "string" && unit.runId.trim()) return [unit.runId];
      if (unit.status !== "available" || !isRecord(unit.result) || typeof unit.result.runId !== "string") return [];
      return unit.result.runId.trim() ? [unit.result.runId] : [];
    }))];
  }
  if (!isRecord(result.workflow)
    || !isRecord(result.workflow.stages)
    || !isRecord(result.workflow.stages.investigator)
    || !isRecord(result.workflow.stages.editor)
    || typeof result.workflow.stages.investigator.runId !== "string"
    || typeof result.workflow.stages.editor.runId !== "string") return [result.runId];
  return [...new Set([
    result.workflow.stages.investigator.runId,
    result.workflow.stages.editor.runId,
  ])];
};

const primarySavedAnalysisAiRunId = (result: SavedAnalysisAiArtifactInput["result"]): string => {
  if (isProjectOverviewAiReadModel(result)) {
    const preferred = [result.keyFindings, result.additionalInsights, ...Object.values(result.sections)]
      .find((unit) => (unit.status === "available"
        && isRecord(unit.result)
        && typeof unit.result.runId === "string"
        && unit.result.runId.trim())
        || (unit.status === "empty" && typeof unit.runId === "string" && unit.runId.trim()));
    if (preferred?.status === "available" && isRecord(preferred.result) && typeof preferred.result.runId === "string") {
      return preferred.result.runId;
    }
    if (preferred?.status === "empty" && typeof preferred.runId === "string") return preferred.runId;
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_RUN_INVALID");
  }
  if (!isPreschoolOverviewAiReadModel(result)) return result.runId;
  if (result.executive.status === "available" || result.executive.status === "empty") {
    return result.executive.result.runId;
  }
  const runIds = savedAnalysisAiRunIds(result);
  if (runIds.length === 0) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_RUN_INVALID");
  return runIds[runIds.length - 1]!;
};

const NGEE_ANN_SAVED_SECTION_IDS = [
  "trend-and-demand",
  "time-behaviour",
  "circuit-concentration",
  "decision-priorities",
] as const;

const isNgeeAnnProjectSavedResult = (
  value: unknown,
  snapshot: ProjectAnalysisSnapshot,
  allowLegacyEmptyWithoutRunId = false,
): value is ProjectOverviewAiReadModel => isProjectOverviewAiReadModel(value)
  && value.rendererKey === "ngee-ann-overview"
  && value.binding.workspaceId === snapshot.context.workspaceId
  && value.binding.projectId === snapshot.context.projectId
  && value.binding.scopeId === snapshot.context.scopeId
  && value.binding.dataSnapshotId === snapshot.dataSnapshot.id
  && value.binding.projectReleaseId === snapshot.projectRelease.id
  && value.binding.analysisPeriod.from === snapshot.context.primaryPeriod.start
  && value.binding.analysisPeriod.to === snapshot.context.primaryPeriod.endExclusive
  && Object.keys(value.sections).sort().join("|") === [...NGEE_ANN_SAVED_SECTION_IDS].sort().join("|")
  && projectOverviewSavedUnits(value).every((unit) =>
    isTerminalProjectOverviewSavedUnit(unit, allowLegacyEmptyWithoutRunId));

const isProjectOverviewAiReadModel = (value: unknown): value is ProjectOverviewAiReadModel => isRecord(value)
  && value.contract === "energyiq-project-overview-ai-read-model@1"
  && value.rendererKey === "ngee-ann-overview"
  && isRecord(value.binding)
  && isRecord(value.binding.analysisPeriod)
  && isRecord(value.binding.generation)
  && typeof value.binding.workspaceId === "string"
  && typeof value.binding.projectId === "string"
  && typeof value.binding.scopeId === "string"
  && typeof value.binding.dataSnapshotId === "string"
  && typeof value.binding.projectReleaseId === "string"
  && typeof value.binding.analysisPeriod.from === "string"
  && typeof value.binding.analysisPeriod.to === "string"
  && typeof value.binding.modelProfileId === "string"
  && Number.isInteger(value.binding.modelProfileRevision)
  && isRecord(value.keyFindings)
  && isRecord(value.sections)
  && isRecord(value.additionalInsights);

const projectOverviewSavedUnits = (value: ProjectOverviewAiReadModel): unknown[] => [
  value.keyFindings,
  ...NGEE_ANN_SAVED_SECTION_IDS.map((sectionId) => value.sections[sectionId]),
  value.additionalInsights,
];

const isTerminalProjectOverviewSavedUnit = (
  value: unknown,
  allowLegacyEmptyWithoutRunId: boolean,
): boolean => {
  if (!isRecord(value)) return false;
  if (value.status === "available") {
    return typeof value.artifactId === "string"
      && value.artifactId.trim().length > 0
      && isRecord(value.result)
      && value.result.status === "available"
      && typeof value.result.runId === "string"
      && value.result.runId.trim().length > 0;
  }
  if (value.status === "empty") {
    return typeof value.artifactId === "string"
      && value.artifactId.trim().length > 0
      && (allowLegacyEmptyWithoutRunId
        || (typeof value.runId === "string" && value.runId.trim().length > 0));
  }
  if (value.status === "failed" || value.status === "unavailable") {
    return typeof value.reason === "string" && value.reason.trim().length > 0;
  }
  return false;
};

const isPreschoolSectionedSavedResult = (
  value: unknown,
  snapshot: ProjectAnalysisSnapshot,
): value is PreschoolOverviewAiReadModel => {
  if (!isPreschoolOverviewAiReadModel(value)
    || value.binding.workspaceId !== snapshot.context.workspaceId
    || value.binding.dataSnapshotId !== snapshot.dataSnapshot.id
    || value.binding.projectReleaseId !== snapshot.projectRelease.id
    || value.binding.projectId !== "preschool-demo"
    || value.binding.scopeId !== snapshot.context.scopeId
    || value.binding.analysisPeriod.from !== snapshot.context.primaryPeriod.start
    || value.binding.analysisPeriod.to !== snapshot.context.primaryPeriod.endExclusive) return false;
  return PRESCHOOL_SECTION_IDS.every((sectionId) =>
    validPreschoolSavedUnit(value.sections[sectionId], value.binding, "section-interpretation", sectionId))
    && validPreschoolSavedUnit(value.executive, value.binding, "executive-synthesis");
};

const isPreschoolOverviewAiReadModel = (value: unknown): value is PreschoolOverviewAiReadModel =>
  isRecord(value)
  && value.artifactKind === "preschool-overview-ai-read-model"
  && value.status === "available"
  && isRecord(value.binding)
  && isRecord(value.binding.analysisPeriod)
  && isRecord(value.sections)
  && isRecord(value.executive);

const savedSectionContractRevision = (
  result: PreschoolOverviewAiReadModel,
): "preschool-section-interpretation-v3" | "preschool-section-interpretation-v4" => {
  const revisions = new Set(PRESCHOOL_SECTION_IDS.flatMap((sectionId) => {
    const unit = result.sections[sectionId];
    if (unit.status !== "available" && unit.status !== "empty") return [];
    const revision = unit.result.contract?.revision;
    return revision === "preschool-section-interpretation-v3"
      || revision === "preschool-section-interpretation-v4"
      ? [revision]
      : [];
  }));
  if (revisions.size !== 1) throw new Error("ENERGYIQ_SAVED_ANALYSIS_AI_RESULT_INVALID");
  return [...revisions][0]!;
};

export const validPreschoolSavedUnit = (
  value: unknown,
  binding: PreschoolOverviewAiReadModel["binding"],
  artifactKind: "section-interpretation" | "executive-synthesis",
  sectionId?: string,
): boolean => {
  if (!isRecord(value) || value.status === "queued" || value.status === "running") return false;
  if (value.status === "unavailable") return typeof value.reason === "string" && Boolean(value.reason.trim());
  if ((value.status !== "available" && value.status !== "empty")
    || typeof value.artifactId !== "string"
    || !isRecord(value.result)
    || value.result.artifactKind !== artifactKind
    || value.result.status !== value.status
    || typeof value.result.providerProfileId !== "string"
    || typeof value.result.runId !== "string"
    || !isRecord(value.result.binding)
    || value.result.binding.dataSnapshotId !== binding.dataSnapshotId
    || value.result.binding.projectReleaseId !== binding.projectReleaseId
    || value.result.binding.modelProfileId !== binding.modelProfileId
    || value.result.binding.modelProfileRevision !== binding.modelProfileRevision) return false;
  if (artifactKind === "section-interpretation") {
    if (value.result.sectionId !== sectionId || !isRecord(value.result.contract)) return false;
    if (value.result.contract.revision === "preschool-section-interpretation-v3") {
      return Array.isArray(value.result.keyPoints);
    }
    return value.result.contract.revision === "preschool-section-interpretation-v4"
      && value.result.packRevision === "v2"
      && isRecord(value.result.capability)
      && value.result.capability.revision === "scoped-read-only-v1"
      && value.result.capability.mode === "scoped-read-only"
      && Array.isArray(value.result.capability.tools)
      && Array.isArray(value.result.toolAudits)
      && Array.isArray(value.result.insights)
      && isRecord(value.result.publication)
      && value.result.publication.policyId === "preschool-section-publication"
      && value.result.publication.policyRevision === "v1"
      && (value.result.status === "empty"
        ? value.result.summary === undefined && value.result.insights.length === 0
        : isRecord(value.result.summary)
          && typeof value.result.summary.text === "string"
          && Boolean(value.result.summary.text.trim())
          && Array.isArray(value.result.summary.evidenceRefs));
  }
  if (!Array.isArray(value.result.sourceSectionArtifactIds) || !isRecord(value.result.contract)) return false;
  if (value.result.contract.id !== "preschool-executive-synthesis") return false;
  if (value.result.contract.revision === "preschool-executive-synthesis-v1") {
    return Array.isArray(value.result.keyFindings);
  }
  if (value.result.contract.revision !== "preschool-executive-synthesis-v4"
    || !Array.isArray(value.result.findings)) return false;
  return value.result.status === "empty"
    ? value.result.summary === undefined && value.result.findings.length === 0
    : isRecord(value.result.summary)
      && typeof value.result.summary.text === "string"
      && Boolean(value.result.summary.text.trim())
      && Array.isArray(value.result.summary.evidenceRefs);
};

const isPreschoolAcceptedSavedResult = (
  result: Record<string, unknown>,
  snapshot: ProjectAnalysisSnapshot,
): boolean => {
  if (!isRecord(result.contract)
    || result.contract.id !== "preschool-ai-accepted-artifact"
    || result.contract.revision !== "v13"
    || !isRecord(result.binding)
    || result.binding.projectId !== snapshot.context.projectId
    || result.binding.scopeId !== snapshot.context.scopeId
    || result.binding.dataSnapshotId !== snapshot.dataSnapshot.id
    || result.binding.projectReleaseId !== snapshot.projectRelease.id
    || result.binding.dataCutoff !== snapshot.context.primaryPeriod.endExclusive
    || !isRecord(result.binding.analysisPeriod)
    || result.binding.analysisPeriod.from !== snapshot.context.primaryPeriod.start
    || result.binding.analysisPeriod.to !== snapshot.context.primaryPeriod.endExclusive
    || result.binding.outputContractRevision !== "v13"
    || !isRecord(result.workflow)
    || result.workflow.id !== "preschool-two-stage"
    || result.workflow.revision !== "preschool-two-stage-v2"
    || !isRecord(result.workflow.methodSkill)
    || result.workflow.methodSkill.id !== "energy-insight-investigation"
    || result.workflow.methodSkill.revision !== "1.0.0"
    || !isRecord(result.workflow.stages)
    || !isRecord(result.workflow.stages.investigator)
    || !isRecord(result.workflow.stages.editor)
    || !isPresentString(result.workflow.stages.investigator.runId)
    || !isPresentString(result.workflow.stages.editor.runId)
    || result.workflow.stages.investigator.promptRevision !== "preschool-investigator-v11"
    || result.workflow.stages.editor.promptRevision !== "preschool-insight-editor-v5"
    || result.workflow.stages.editor.runId !== result.runId
    || result.workflow.stages.investigator.runId === result.workflow.stages.editor.runId
    || !Array.isArray(result.findings)) return false;
  return result.findings.every((finding) => isRecord(finding)
    && isPresentString(finding.id)
    && isRecord(finding.binding)
    && finding.binding.projectId === snapshot.context.projectId
    && finding.binding.scopeId === snapshot.context.scopeId
    && finding.binding.dataSnapshotId === snapshot.dataSnapshot.id
    && finding.binding.projectReleaseId === snapshot.projectRelease.id
    && finding.binding.dataCutoff === snapshot.context.primaryPeriod.endExclusive
    && isRecord(finding.binding.analysisPeriod)
    && finding.binding.analysisPeriod.from === snapshot.context.primaryPeriod.start
    && finding.binding.analysisPeriod.to === snapshot.context.primaryPeriod.endExclusive
    && finding.binding.outputContractRevision === "v13"
    && Array.isArray(finding.placementTargets)
    && finding.placementTargets.length > 0
    && finding.placementTargets.every(isPreschoolPlacementTarget)
    && (finding.epistemicLevel === "verified"
      || finding.epistemicLevel === "hypothesis"
      || finding.epistemicLevel === "exploration-idea")
    && (finding.relationship === "supports"
      || finding.relationship === "challenges"
      || finding.relationship === "independent")
    && isStringArray(finding.signalRefs)
    && isPresentString(finding.title)
    && isPresentString(finding.takeaway)
    && isOptionalPresentString(finding.interpretation)
    && isPresentString(finding.action)
    && isPresentString(finding.expectedIfAct)
    && isPresentString(finding.ifIgnored)
    && isOptionalPresentString(finding.possibleExplanation)
    && isOptionalPresentString(finding.verification)
    && isPresentString(finding.uncertainty)
    && (!isPresentString(finding.possibleExplanation) || isPresentString(finding.verification))
    && (finding.epistemicLevel === "verified"
      || isPresentString(finding.verification)
      || isPresentString(finding.uncertainty))
    && isRecord(finding.evidence)
    && finding.evidence.snapshotId === snapshot.dataSnapshot.id
    && isRecord(finding.evidence.period)
    && finding.evidence.period.from === snapshot.context.primaryPeriod.start
    && finding.evidence.period.to === snapshot.context.primaryPeriod.endExclusive
    && Array.isArray(finding.evidence.deterministic)
    && Array.isArray(finding.evidence.tools)
    && (finding.epistemicLevel !== "verified"
      || finding.evidence.deterministic.length > 0
      || finding.evidence.tools.length > 0));
};

const isPreschoolPlacementTarget = (value: unknown): boolean =>
  value === "preschool.overall-key-findings"
  || value === "preschool.benchmark"
  || value === "preschool.standby"
  || value === "preschool.operating-hours"
  || value === "preschool.forecast"
  || value === "cross-section";

const isPresentString = (value: unknown): value is string =>
  typeof value === "string" && Boolean(value.trim());

const isOptionalPresentString = (value: unknown): boolean => value === undefined || isPresentString(value);

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every(isPresentString);

const materializeSavedAiFinding = (finding: Record<string, unknown>): Record<string, unknown> => {
  const { presentation: _untrustedPresentation, ...findingWithoutPresentation } = finding;
  const presentation = parseAiFindingPresentation(finding.presentation);
  if (!presentation || !isRecord(finding.evidence)) return findingWithoutPresentation;
  const deterministicIds = Array.isArray(finding.evidence.deterministic)
    ? finding.evidence.deterministic.flatMap((item) => (
        isRecord(item) && typeof item.id === "string" && item.id.trim() ? [item.id] : []
      ))
    : [];
  const sqlIndexes = Array.isArray(finding.evidence.tools)
    ? finding.evidence.tools.flatMap((tool) => (
        isRecord(tool)
        && typeof tool.evidenceIndex === "number"
        && Number.isSafeInteger(tool.evidenceIndex)
        && tool.evidenceIndex > 0
          ? [tool.evidenceIndex]
          : []
      ))
    : [];
  const materialized = filterAiFindingPresentationEvidence(presentation, {
    evidenceRefs: deterministicIds,
    evidenceSqlIndexes: sqlIndexes,
  });
  return {
    ...findingWithoutPresentation,
    ...(materialized ? { presentation: materialized } : {}),
  };
};

const parseSavedAnalysisSnapshot = (
  record: EnergyIqSavedAnalysisRecord,
): ProjectAnalysisSnapshot | undefined => {
  if (!record.snapshot_json) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(record.snapshot_json) as unknown;
  } catch {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_SNAPSHOT_INVALID");
  }
  if (!isRecord(value)
    || !isRecord(value.context)
    || !isRecord(value.projectRelease)
    || !isRecord(value.renderer)
    || !isRecord(value.dataSnapshot)
    || !isRecord(value.analysis)
    || !isRecord(value.analysis.provenance)) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_SNAPSHOT_INVALID");
  }
  const rendererKey = value.renderer.key;
  if (value.context.projectId !== record.project_id
    || value.context.scopeId !== record.scope_id
    || value.context.resource !== record.resource
    || value.context.dataSnapshotId !== record.data_snapshot_id
    || value.projectRelease.templateRevisionId !== record.template_revision_id
    || value.dataSnapshot.id !== record.data_snapshot_id
    || value.analysis.provenance.dataSnapshotId !== record.data_snapshot_id
    || (rendererKey !== "ngee-ann-overview"
      && rendererKey !== "preschool-overview"
      && rendererKey !== "tuya-office-overview"
      && rendererKey !== "energy-template-overview")) {
    throw new Error("ENERGYIQ_SAVED_ANALYSIS_SNAPSHOT_INVALID");
  }
  return value as ProjectAnalysisSnapshot;
};

const requireEnergyAdmin = (
  context: Required<ConfigApiContext>,
  user: ReturnType<Required<ConfigApiContext>["metadataStore"]["users"]["getById"]>,
  rolePersistence: "ensure" | "read-only" = "ensure",
) => {
  const access = resolveEnergyAccessContext({
    metadataStore: context.metadataStore,
    user,
    requestedWorkspaceId: context.workspaceId,
    rolePersistence,
  });
  if (access.role !== "admin") {
    throw new Error("ENERGYIQ_ADMIN_REQUIRED");
  }
  return access;
};

const requireEnergyProjectAccess = (
  context: Required<ConfigApiContext>,
  user: ReturnType<Required<ConfigApiContext>["metadataStore"]["users"]["getById"]>,
  projectId: string,
) => {
  const access = resolveEnergyAccessContext({
    metadataStore: context.metadataStore,
    user,
    requestedWorkspaceId: context.workspaceId,
  });
  const project = context.metadataStore.energyIq.getProject(projectId);
  const visible = access.projects.find((candidate) => candidate.id === project.id
    && candidate.workspaceId === access.activeWorkspaceId);
  if (!visible || project.workspace_id !== access.activeWorkspaceId
    || (visible.status !== "published" && access.role !== "admin")) {
    throw new AuthError(403, "FORBIDDEN", "ENERGYIQ_PROJECT_FORBIDDEN");
  }
  return access;
};

const transitionInsightMethodProposal = <T>(transition: () => T): T => {
  try {
    return transition();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("INSIGHT_METHOD_NOT_")) {
      throw new Error(`ENERGYIQ_INSIGHT_METHOD_TRANSITION_CONFLICT:${message}`);
    }
    throw error;
  }
};

/**
 * Lets a super admin, or anyone whose role in the project's Organisation allows `needed` on one of `areas`, through.
 * The project must belong to the Organisation named by the request.
 */
const requireProjectArea = (
  context: Required<ConfigApiContext>,
  user: ReturnType<Required<ConfigApiContext>["metadataStore"]["users"]["getById"]>,
  projectId: string,
  areas: EnergyIqPermissionArea[],
  needed: "read" | "write"
): void => {
  const project = context.metadataStore.energyIq.getProject(projectId);
  if (project.workspace_id !== context.workspaceId) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
  const permissions = resolveEnergyPermissions(context.metadataStore, user, context.workspaceId);
  if (!areas.some((area) => canDo(permissions, area, needed))) throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
};

const requireEnergyAdminProject = (
  context: Required<ConfigApiContext>,
  user: ReturnType<Required<ConfigApiContext>["metadataStore"]["users"]["getById"]>,
  projectId: string
): void => {
  const access = requireEnergyAdmin(context, user);
  const project = context.metadataStore.energyIq.getProject(projectId);
  if (project.workspace_id !== access.activeWorkspaceId) {
    throw new Error("ENERGYIQ_PROJECT_FORBIDDEN");
  }
};

/** Reads `organisationRoles: { [organisationId]: roleId }`; absent means "leave Organisation roles as they are". */
const optionalOrganisationRoles = (body: Record<string, unknown>): { organisationRoles?: Record<string, string> } => {
  if (!isPlainRecord(body.organisationRoles)) return {};
  return {
    organisationRoles: Object.fromEntries(
      Object.entries(body.organisationRoles).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0)
    )
  };
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJsonBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) {
      throw new Error("ENERGYIQ_INVALID_BODY");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new Error("ENERGYIQ_INVALID_BODY");
  }
};

const parseQueryContextRequest = (value: unknown): EnergyQueryContextRequest => {
  if (!isRecord(value) || typeof value.projectId !== "string") {
    throw new Error("ENERGYIQ_PROJECT_REQUIRED");
  }
  const resource = value.resource === "water" ? "water" : "electricity";
  const allowedPeriods = new Set(["Yesterday", "Last 7 days", "Last 30 days", "Previous week", "Previous month", "Custom"]);
  if (value.period !== undefined && (
    typeof value.period !== "string" || !allowedPeriods.has(value.period)
  )) {
    throw new Error("ENERGYIQ_PERIOD_INVALID");
  }
  if (value.analysisWindow !== undefined
    && value.analysisWindow !== "all-available"
    && value.analysisWindow !== "latest-complete-day"
    && value.analysisWindow !== "latest-complete-7d"
    && value.analysisWindow !== "current-project-overview"
    && value.analysisWindow !== "current-overview-28d"
    && value.analysisWindow !== "current-month-to-date") {
    throw new Error("ENERGYIQ_ANALYSIS_WINDOW_INVALID");
  }
  if (value.analysisWindow === "all-available"
    && (value.period !== undefined || value.from !== undefined || value.to !== undefined)) {
    throw new Error("ENERGYIQ_ANALYSIS_WINDOW_AMBIGUOUS");
  }
  const period: EnergyPeriod = value.period === undefined
    ? "Last 30 days"
    : value.period as EnergyPeriod;
  const expectedDataSnapshotId = parseExpectedIdentity(value, "expectedDataSnapshotId");
  const expectedProjectReleaseId = parseExpectedIdentity(
    value,
    "expectedProjectReleaseId",
    true,
  );
  const expectedHierarchyRevisionId = parseExpectedIdentity(
    value,
    "expectedHierarchyRevisionId",
  );
  const expectedMeterMappingRevisionId = parseExpectedIdentity(
    value,
    "expectedMeterMappingRevisionId",
  );
  const expectedMeterFormulaRevisionId = parseExpectedIdentity(
    value,
    "expectedMeterFormulaRevisionId",
  );
  return {
    projectId: value.projectId,
    ...(typeof value.scopeId === "string" ? { scopeId: value.scopeId } : {}),
    resource,
    period,
    ...(typeof value.from === "string" ? { from: value.from } : {}),
    ...(typeof value.to === "string" ? { to: value.to } : {}),
    ...(value.analysisWindow === "all-available"
      || value.analysisWindow === "latest-complete-day"
      || value.analysisWindow === "latest-complete-7d"
      || value.analysisWindow === "current-project-overview"
      || value.analysisWindow === "current-overview-28d"
      || value.analysisWindow === "current-month-to-date"
      ? { analysisWindow: value.analysisWindow }
      : {}),
    ...(expectedDataSnapshotId ? { expectedDataSnapshotId } : {}),
    ...(expectedProjectReleaseId !== undefined ? { expectedProjectReleaseId } : {}),
    ...(expectedHierarchyRevisionId ? { expectedHierarchyRevisionId } : {}),
    ...(expectedMeterMappingRevisionId ? { expectedMeterMappingRevisionId } : {}),
    ...(expectedMeterFormulaRevisionId ? { expectedMeterFormulaRevisionId } : {}),
  };
};

const parseExpectedIdentity = (
  value: Record<string, unknown>,
  field: string,
  allowNull = false,
): string | null | undefined => {
  if (!Object.prototype.hasOwnProperty.call(value, field)) return undefined;
  const candidate = value[field];
  if (allowNull && candidate === null) return null;
  if (typeof candidate === "string" && candidate.trim()) return candidate;
  throw new Error(`ENERGYIQ_EXPECTED_IDENTITY_INVALID:${field}`);
};

const resolveRequestedEnergyQueryContext = async (input: {
  context: Required<ConfigApiContext>;
  user: UserRecord;
  query: EnergyQueryContextRequest;
  dependencies: EnergyApiDependencies;
}) => {
  const requiresCurrentOverviewIdentity = input.query.analysisWindow === "latest-complete-day"
    || input.query.analysisWindow === "latest-complete-7d"
    || input.query.analysisWindow === "current-project-overview"
    || input.query.analysisWindow === "current-overview-28d"
    || input.query.analysisWindow === "current-month-to-date";
  const resolved = input.query.analysisWindow === "all-available"
    ? await resolveRequestedPublishedEnergyQueryContext(input)
    : requiresCurrentOverviewIdentity
      ? await (input.dependencies.resolveCurrentProjectOverviewIdentity
          ?? resolveCurrentProjectOverviewIdentity)({
          metadataStore: input.context.metadataStore,
          dataGateway: input.context.dataGateway,
          user: input.user,
          workspaceId: input.context.workspaceId,
          request: input.query,
        })
      : resolvePublishedEnergyQueryContext({
        metadataStore: input.context.metadataStore,
        user: input.user,
        workspaceId: input.context.workspaceId,
        request: input.query,
      });
  if ("validatePinnedOverviewPeriod" in resolved
    && typeof resolved.validatePinnedOverviewPeriod === "function") {
    await resolved.validatePinnedOverviewPeriod();
  }
  return {
    ...resolved.context,
    ...(resolved.projectRelease?.id
      ? { projectReleaseId: resolved.projectRelease.id }
      : {}),
  };
};

const resolveRequestedPublishedEnergyQueryContext = async (input: {
  context: Required<ConfigApiContext>;
  user: UserRecord;
  query: EnergyQueryContextRequest;
  dependencies: EnergyApiDependencies;
}) => {
  return resolveAllAvailableProjectAnalysisIdentity({
    metadataStore: input.context.metadataStore,
    dataGateway: input.context.dataGateway,
    user: input.user,
    workspaceId: input.context.workspaceId,
    request: input.query,
    readEligibleCoverage: input.dependencies.readAnalysisEligibleCoverage
      ?? readEnergyAnalysisEligibleCoverage,
  });
};

/** Absent means the Overview keeps its default monthly report. */
const parseOverviewCadence = (value: unknown): EnergyIqOverviewCadence | undefined => {
  if (value === undefined || value === null) return undefined;
  if (value === "monthly" || value === "weekly") return value;
  throw new Error("ENERGYIQ_PROJECT_OVERVIEW_CADENCE_INVALID");
};

const parseProjectSetupDocument = (value: unknown): EnergyIqProjectSetupDocument => {
  const document = requireRecord(value, "ENERGYIQ_SETUP_DOCUMENT_INVALID");
  const project = requireRecord(document.project, "ENERGYIQ_SETUP_PROJECT_INVALID");
  if (!Array.isArray(document.tiers) || !Array.isArray(document.nodes)) {
    throw new Error("ENERGYIQ_SETUP_DOCUMENT_INVALID");
  }
  const meterMapping = document.meter_mapping === undefined
    ? undefined
    : parseMeterMappingDraft(document.meter_mapping);
  const sourceManifest = document.source_manifest === undefined
    ? undefined
    : parseSourceManifest(document.source_manifest);
  const overviewCadence = parseOverviewCadence(project.overview_cadence);
  return {
    project: {
      name: requireNonEmptyString(project.name, "ENERGYIQ_PROJECT_NAME_REQUIRED"),
      timezone: requireNonEmptyString(project.timezone, "ENERGYIQ_PROJECT_TIMEZONE_REQUIRED"),
      ...(overviewCadence ? { overview_cadence: overviewCadence } : {})
    },
    tier_structure_locked: typeof document.tier_structure_locked === "boolean"
      ? document.tier_structure_locked
      : document.nodes.length > 0,
    tiers: document.tiers.map((value, index) => {
      const tier = requireRecord(value, `ENERGYIQ_TIER_INVALID:${index}`);
      const description = optionalString(tier.description);
      return {
        id: requireNonEmptyString(tier.id, `ENERGYIQ_TIER_ID_REQUIRED:${index}`),
        ordinal: requireInteger(tier.ordinal, `ENERGYIQ_TIER_ORDINAL_REQUIRED:${index}`),
        alias: requireNonEmptyString(tier.alias, `ENERGYIQ_TIER_ALIAS_REQUIRED:${index}`),
        ...(description ? { description } : {})
      };
    }),
    nodes: document.nodes.map((value, index) => {
      const node = requireRecord(value, `ENERGYIQ_NODE_INVALID:${index}`);
      const parentId = optionalString(node.parent_id);
      const areaSqm = optionalNumber(node.area_sqm);
      const occupantCount = optionalNumber(node.occupant_count);
      const effectiveFrom = optionalString(node.effective_from);
      const effectiveTo = optionalString(node.effective_to);
      const independentReason = optionalString(node.independent_reason);
      const metadata = node.metadata === undefined
        ? undefined
        : requireRecord(node.metadata, `ENERGYIQ_NODE_METADATA_INVALID:${index}`);
      return {
        id: requireNonEmptyString(node.id, `ENERGYIQ_NODE_ID_REQUIRED:${index}`),
        tier_definition_id: requireNonEmptyString(
          node.tier_definition_id,
          `ENERGYIQ_NODE_TIER_REQUIRED:${index}`
        ),
        ...(parentId ? { parent_id: parentId } : {}),
        name: requireNonEmptyString(node.name, `ENERGYIQ_NODE_NAME_REQUIRED:${index}`),
        sort_order: requireInteger(node.sort_order, `ENERGYIQ_NODE_SORT_ORDER_REQUIRED:${index}`),
        ...(areaSqm === undefined ? {} : { area_sqm: areaSqm }),
        ...(occupantCount === undefined ? {} : { occupant_count: occupantCount }),
        metadata_status: node.metadata_status === "confirmed" ? "confirmed" : "provisional",
        ...(effectiveFrom ? { effective_from: effectiveFrom } : {}),
        ...(effectiveTo ? { effective_to: effectiveTo } : {}),
        ...(independentReason ? { independent_reason: independentReason } : {}),
        ...(metadata ? { metadata } : {})
      };
    }),
    ...(sourceManifest ? { source_manifest: sourceManifest } : {}),
    ...(meterMapping ? { meter_mapping: meterMapping } : {})
  };
};

const parseSourceManifest = (
  value: unknown,
): NonNullable<EnergyIqProjectSetupDocument["source_manifest"]> => {
  const manifest = requireRecord(value, "ENERGYIQ_SOURCE_MANIFEST_INVALID");
  if (!Array.isArray(manifest.source_sha256) || manifest.source_sha256.length === 0) {
    throw new Error("ENERGYIQ_SOURCE_MANIFEST_REQUIRED");
  }
  const sourceSha256 = manifest.source_sha256.map((candidate, index) => {
    const sha256 = requireNonEmptyString(
      candidate,
      `ENERGYIQ_SOURCE_MANIFEST_SHA_REQUIRED:${index}`,
    ).toLocaleLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error(`ENERGYIQ_SOURCE_MANIFEST_SHA_INVALID:${index}`);
    }
    return sha256;
  });
  return createEnergyIqSourceManifest(sourceSha256, manifest.confirmed === true);
};

const parseTariffScheduleEntries = (value: unknown): EnergyIqTariffScheduleEntry[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("ENERGYIQ_TARIFF_ENTRIES_REQUIRED");
  }
  return value.map((candidate, index) => {
    const entry = requireRecord(candidate, `ENERGYIQ_TARIFF_ENTRY_INVALID:${index}`);
    const effectiveTo = optionalString(entry.effectiveTo);
    const rateBasis = optionalString(entry.rateBasis);
    const tax = entry.tax === undefined
      ? undefined
      : requireRecord(entry.tax, `ENERGYIQ_TARIFF_TAX_INVALID:${index}`);
    if ((rateBasis === undefined) !== (tax === undefined)) {
      throw new Error(`ENERGYIQ_TARIFF_TAX_BASIS_INCOMPLETE:${index}`);
    }
    if (rateBasis !== undefined && rateBasis !== "tax_inclusive" && rateBasis !== "tax_exclusive") {
      throw new Error(`ENERGYIQ_TARIFF_RATE_BASIS_INVALID:${index}`);
    }
    const taxRatePct = tax?.ratePct;
    if (tax && (typeof taxRatePct !== "number" || !Number.isFinite(taxRatePct) || taxRatePct < 0)) {
      throw new Error(`ENERGYIQ_TARIFF_TAX_RATE_INVALID:${index}`);
    }
    return {
      id: `tariff-entry-${randomUUID()}`,
      owner: parsePolicyOwner(entry.owner, `ENERGYIQ_TARIFF_OWNER_INVALID:${index}`),
      effective_from: requireNonEmptyString(
        entry.effectiveFrom,
        `ENERGYIQ_TARIFF_EFFECTIVE_FROM_REQUIRED:${index}`,
      ),
      ...(effectiveTo ? { effective_to: effectiveTo } : {}),
      currency: requireNonEmptyString(entry.currency, `ENERGYIQ_TARIFF_CURRENCY_REQUIRED:${index}`).toUpperCase(),
      rate_per_kwh: requirePositiveNumber(entry.ratePerKwh, `ENERGYIQ_TARIFF_RATE_INVALID:${index}`),
      ...(rateBasis ? {
        rate_basis: rateBasis,
        tax: {
          name: requireNonEmptyString(tax?.name, `ENERGYIQ_TARIFF_TAX_NAME_REQUIRED:${index}`),
          rate_pct: taxRatePct as number,
        },
      } : {}),
      ...parseTariffTimeOfUse(entry.timeOfUse, index),
      ...parseTariffFixedCharges(entry.fixedCharges, index),
      ...parseTariffPlan(entry.plan, index),
    };
  });
};

const AUDIT_CATEGORIES: Record<string, { categories?: string[]; eventTypes?: string[] }> = {
  "sign-in": { categories: ["auth."] },
  access: { categories: ["energyiq.user_", "energyiq.team_", "energyiq.role_", "energyiq.organisation_"] },
  projects: { categories: ["energyiq.project_", "energyiq.electricity_rate", "energyiq.hours_", "energyiq.policy_", "energyiq.setup_",
    "energyiq.changes_made_live", "energyiq.data_import", "energyiq.live_connection", "energyiq.locations_", "energyiq.analysis_rules",
    "energyiq.overview_layout", "energyiq.budget_carbon", "energyiq.site_change", "energyiq.meter_alerts", "energyiq.report_"] },
  ai: { categories: ["energyiq.ai_"] },
  platform: { categories: ["energyiq.platform_", "energyiq.support_", "energyiq.audit_"] },
};

/** The platform audit history for super admins: a page of events as JSON, or every matching event as a CSV file. */
const auditHistoryResponse = (metadataStore: MetadataStore, params: URLSearchParams): ConfigApiResponse => {
  const category = AUDIT_CATEGORIES[params.get("category") ?? ""] ?? {};
  const filter = {
    ...(params.get("from") ? { from: params.get("from")! } : {}),
    ...(params.get("to") ? { to: params.get("to")! } : {}),
    ...category,
    ...(params.get("search") ? { search: params.get("search")! } : {}),
  };
  const projectNames = new Map<string, string>();
  const workspaceNames = new Map<string, string>();
  const userEmails = new Map<string, string | undefined>();
  const emailOf = (userId: string) => {
    if (!userEmails.has(userId)) {
      try { userEmails.set(userId, metadataStore.users.getById({ user_id: userId }).email ?? undefined); } catch { userEmails.set(userId, undefined); }
    }
    return userEmails.get(userId);
  };
  const describe = (event: { metadata_json?: string }) => {
    let metadata: Record<string, unknown> = {};
    try { metadata = event.metadata_json ? JSON.parse(event.metadata_json) as Record<string, unknown> : {}; } catch { metadata = {}; }
    const projectId = typeof metadata.projectId === "string" ? metadata.projectId : undefined;
    const workspaceId = typeof metadata.workspaceId === "string" ? metadata.workspaceId
      : typeof metadata.organisationId === "string" ? metadata.organisationId
        : typeof metadata.toWorkspaceId === "string" ? metadata.toWorkspaceId
          : Array.isArray(metadata.organisationIds) && typeof metadata.organisationIds[0] === "string" ? metadata.organisationIds[0] : undefined;
    // Who or what the change was made to, when it was not the actor themselves.
    const target = typeof metadata.targetUserId === "string" ? emailOf(metadata.targetUserId) ?? metadata.targetUserId
      : typeof metadata.email === "string" ? metadata.email
        : typeof metadata.name === "string" ? metadata.name : undefined;
    if (projectId && !projectNames.has(projectId)) {
      try { projectNames.set(projectId, metadataStore.energyIq.getProject(projectId).name); } catch { projectNames.set(projectId, projectId); }
    }
    if (workspaceId && !workspaceNames.has(workspaceId)) {
      try { workspaceNames.set(workspaceId, metadataStore.workspaces.get({ id: workspaceId }).name); } catch { workspaceNames.set(workspaceId, workspaceId); }
    }
    return {
      ...(projectId ? { project: projectNames.get(projectId)! } : {}),
      ...(workspaceId ? { organisation: workspaceNames.get(workspaceId)! } : {}),
      ...(typeof metadata.action === "string" ? { action: metadata.action } : {}),
      ...(target ? { target } : {}),
      details: metadata,
    };
  };
  const shape = (event: ReturnType<MetadataStore["authAuditEvents"]["get"]>) => ({
    id: event.id,
    at: event.created_at,
    type: event.event_type,
    ...((event.email ?? (event.user_id ? emailOf(event.user_id) : undefined)) ? { email: event.email ?? emailOf(event.user_id!)! } : {}),
    ...(event.ip_address ? { ip: event.ip_address } : {}),
    ...describe(event),
  });
  if (params.get("format") === "csv") {
    const rows: string[][] = [["When (UTC)", "Who", "What", "Affected", "Organisation", "Project", "IP address", "Details"]];
    // Every matching event, page by page: an auditor's export must not stop at an arbitrary row count.
    let before: string | undefined;
    do {
      const result = metadataStore.authAuditEvents.list({ ...filter, limit: 500, ...(before ? { before } : {}) });
      for (const event of result.events.map(shape)) {
        rows.push([event.at, event.email ?? "", event.type, event.target ?? "", event.organisation ?? "", event.project ?? "", event.ip ?? "", event.action ?? JSON.stringify(event.details)]);
      }
      before = result.next;
    } while (before);
    return {
      status: 200,
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=\"audit-history.csv\"" },
      body: csvBody(rows),
    };
  }
  const limit = Number(params.get("limit") ?? 100);
  const result = metadataStore.authAuditEvents.list({
    ...filter,
    limit: Number.isFinite(limit) ? limit : 100,
    ...(params.get("before") ? { before: params.get("before")! } : {}),
  });
  return { status: 200, body: createSuccessResult({ events: result.events.map(shape), ...(result.next ? { next: result.next } : {}) }) };
};

/** Where a new site is: { country: "SG" | "MY", state? }. Checked before anything is created. */
const parseProjectRegion = (value: unknown): EnergyIqProjectRegion | undefined => {
  if (value === undefined || value === null) return undefined;
  const region = requireRecord(value, "ENERGYIQ_PROJECT_REGION_INVALID");
  const state = optionalString(region.state);
  return normalizeProjectRegion({
    country: region.country as EnergyIqProjectRegion["country"],
    ...(state ? { state } : {}),
  });
};

/** Peak hours and price; the entry's own rate is then the off-peak price. The store checks the details. */
const parseTariffTimeOfUse = (value: unknown, index: number): Pick<EnergyIqTariffScheduleEntry, "time_of_use"> => {
  if (value === undefined || value === null) return {};
  const timeOfUse = requireRecord(value, `ENERGYIQ_TARIFF_TIME_OF_USE_INVALID:${index}`);
  if (!Array.isArray(timeOfUse.peakWindows)) throw new Error(`ENERGYIQ_TARIFF_PEAK_WINDOWS_REQUIRED:${index}`);
  return {
    time_of_use: {
      peak_rate_per_kwh: requirePositiveNumber(timeOfUse.peakRatePerKwh, `ENERGYIQ_TARIFF_PEAK_RATE_INVALID:${index}`),
      peak_windows: timeOfUse.peakWindows.map((candidate) => {
        const window = requireRecord(candidate, `ENERGYIQ_TARIFF_PEAK_WINDOW_INVALID:${index}`);
        if (!Array.isArray(window.days)) throw new Error(`ENERGYIQ_TARIFF_PEAK_DAYS_INVALID:${index}`);
        return {
          days: window.days as EnergyIqOperatingDay[],
          from: requireNonEmptyString(window.from, `ENERGYIQ_TARIFF_PEAK_WINDOW_INVALID:${index}`),
          to: requireNonEmptyString(window.to, `ENERGYIQ_TARIFF_PEAK_WINDOW_INVALID:${index}`),
        };
      }),
      holidays_off_peak: timeOfUse.holidaysOffPeak === true,
    },
  };
};

const parseTariffFixedCharges = (value: unknown, index: number): Pick<EnergyIqTariffScheduleEntry, "fixed_charges"> => {
  if (value === undefined || value === null) return {};
  if (!Array.isArray(value)) throw new Error(`ENERGYIQ_TARIFF_FIXED_CHARGE_INVALID:${index}`);
  if (value.length === 0) return {};
  return {
    fixed_charges: value.map((candidate) => {
      const charge = requireRecord(candidate, `ENERGYIQ_TARIFF_FIXED_CHARGE_INVALID:${index}`);
      return {
        label: requireNonEmptyString(charge.label, `ENERGYIQ_TARIFF_FIXED_CHARGE_INVALID:${index}`),
        amount: typeof charge.amount === "number" ? charge.amount : Number.NaN,
        unit: charge.unit as "per_month" | "per_kw_month",
      };
    }),
  };
};

const parseTariffPlan = (value: unknown, index: number): Pick<EnergyIqTariffScheduleEntry, "plan"> => {
  if (value === undefined || value === null) return {};
  const plan = requireRecord(value, `ENERGYIQ_TARIFF_PLAN_INVALID:${index}`);
  const source = optionalString(plan.source);
  return {
    plan: {
      id: requireNonEmptyString(plan.id, `ENERGYIQ_TARIFF_PLAN_INVALID:${index}`),
      label: requireNonEmptyString(plan.label, `ENERGYIQ_TARIFF_PLAN_INVALID:${index}`),
      ...(source ? { source } : {}),
    },
  };
};

const OPERATING_POLICY_DAYS: EnergyIqOperatingDay[] = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

const parseOperatingCalendarEntries = (value: unknown): EnergyIqOperatingCalendarEntry[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("ENERGYIQ_OPERATING_CALENDAR_ENTRIES_REQUIRED");
  }
  return value.map((candidate, index) => {
    const entry = requireRecord(candidate, `ENERGYIQ_OPERATING_CALENDAR_ENTRY_INVALID:${index}`);
    const effectiveTo = optionalString(entry.effectiveTo);
    const weekly = requireRecord(entry.weekly, `ENERGYIQ_OPERATING_WEEKLY_REQUIRED:${index}`);
    const parsedWeekly = Object.fromEntries(OPERATING_POLICY_DAYS.map((day) => [
      day,
      parseOperatingTimeRanges(weekly[day], `ENERGYIQ_OPERATING_DAY_INVALID:${index}:${day}`),
    ])) as Record<EnergyIqOperatingDay, EnergyIqOperatingTimeRange[]>;
    const exceptions = entry.exceptions === undefined
      ? undefined
      : parseOperatingExceptions(entry.exceptions, index);
    if (entry.hoursMeaning !== undefined && entry.hoursMeaning !== "opening" && entry.hoursMeaning !== "lights_on") {
      throw new Error(`ENERGYIQ_OPERATING_HOURS_MEANING_INVALID:${index}`);
    }
    return {
      id: `calendar-entry-${randomUUID()}`,
      owner: parsePolicyOwner(entry.owner, `ENERGYIQ_OPERATING_OWNER_INVALID:${index}`),
      effective_from: requireNonEmptyString(
        entry.effectiveFrom,
        `ENERGYIQ_OPERATING_EFFECTIVE_FROM_REQUIRED:${index}`,
      ),
      ...(effectiveTo ? { effective_to: effectiveTo } : {}),
      weekly: parsedWeekly,
      ...(exceptions ? { exceptions } : {}),
      ...(entry.hoursMeaning === "lights_on" ? { hours_meaning: "lights_on" as const } : {}),
    };
  });
};

const parseAcademicCalendarPeriods = (value: unknown): EnergyIqAcademicCalendarPeriod[] => {
  if (!Array.isArray(value)) throw new Error("ENERGYIQ_ACADEMIC_CALENDAR_PERIODS_INVALID");
  return value.map((candidate, index) => {
    const period = requireRecord(candidate, `ENERGYIQ_ACADEMIC_CALENDAR_PERIOD_INVALID:${index}`);
    const phase = period.phase;
    if (
      phase !== "teaching"
      && phase !== "term_break"
      && phase !== "study_exam"
      && phase !== "vacation"
    ) {
      throw new Error(`ENERGYIQ_ACADEMIC_CALENDAR_PHASE_INVALID:${index}`);
    }
    const label = optionalString(period.label);
    const source = requireRecord(period.source, `ENERGYIQ_ACADEMIC_CALENDAR_SOURCE_INVALID:${index}`);
    const sourceUrl = optionalString(source.url);
    return {
      id: requireNonEmptyString(period.id, `ENERGYIQ_ACADEMIC_CALENDAR_ID_REQUIRED:${index}`),
      from: requireNonEmptyString(period.from, `ENERGYIQ_ACADEMIC_CALENDAR_FROM_REQUIRED:${index}`),
      to: requireNonEmptyString(period.to, `ENERGYIQ_ACADEMIC_CALENDAR_TO_REQUIRED:${index}`),
      phase,
      ...(label ? { label } : {}),
      source: {
        label: requireNonEmptyString(source.label, `ENERGYIQ_ACADEMIC_CALENDAR_SOURCE_LABEL_REQUIRED:${index}`),
        ...(sourceUrl ? { url: sourceUrl } : {}),
      },
    };
  });
};

const resolveAcademicCalendarPeriodsForPublication = (
  context: Required<ConfigApiContext>,
  projectId: string,
  value: unknown,
): EnergyIqAcademicCalendarPeriod[] => {
  if (value !== undefined) return parseAcademicCalendarPeriods(value);
  const currentCalendarVersion = context.metadataStore.energyIq.operationalPolicy
    .getActivePolicyVersions(projectId).business_calendar_version;
  if (!currentCalendarVersion) return [];
  return context.metadataStore.energyIq.operationalPolicy
    .getOperatingCalendar(currentCalendarVersion).academic_periods ?? [];
};

const parsePolicyOwner = (value: unknown, message: string): EnergyIqPolicyOwner => {
  const owner = requireRecord(value, message);
  if (owner.kind === "project") return { kind: "project" };
  if (owner.kind === "scope") {
    return {
      kind: "scope",
      scope_id: requireNonEmptyString(owner.scopeId, `${message}:SCOPE_REQUIRED`),
    };
  }
  throw new Error(message);
};

const parseOperatingTimeRanges = (
  value: unknown,
  message: string,
): EnergyIqOperatingTimeRange[] => {
  if (!Array.isArray(value)) throw new Error(message);
  return value.map((candidate, index) => {
    const range = requireRecord(candidate, `${message}:${index}`);
    return {
      from: requireNonEmptyString(range.from, `${message}:${index}:FROM_REQUIRED`),
      to: requireNonEmptyString(range.to, `${message}:${index}:TO_REQUIRED`),
    };
  });
};

const parseOperatingExceptions = (
  value: unknown,
  entryIndex: number,
): NonNullable<EnergyIqOperatingCalendarEntry["exceptions"]> => {
  if (!Array.isArray(value)) {
    throw new Error(`ENERGYIQ_OPERATING_EXCEPTIONS_INVALID:${entryIndex}`);
  }
  return value.map((candidate, exceptionIndex) => {
    const exception = requireRecord(
      candidate,
      `ENERGYIQ_OPERATING_EXCEPTION_INVALID:${entryIndex}:${exceptionIndex}`,
    );
    const label = optionalString(exception.label);
    const classification = exception.classification === undefined
      ? undefined
      : requireOperatingExceptionClassification(
        exception.classification,
        entryIndex,
        exceptionIndex,
      );
    return {
      date: requireNonEmptyString(
        exception.date,
        `ENERGYIQ_OPERATING_EXCEPTION_DATE_REQUIRED:${entryIndex}:${exceptionIndex}`,
      ),
      operating: parseOperatingTimeRanges(
        exception.operating,
        `ENERGYIQ_OPERATING_EXCEPTION_RANGES_INVALID:${entryIndex}:${exceptionIndex}`,
      ),
      ...(label ? { label } : {}),
      ...(classification ? { classification } : {}),
    };
  });
};

const requireOperatingExceptionClassification = (
  value: unknown,
  entryIndex: number,
  exceptionIndex: number,
): "public_holiday" | "special_closure" | "special_operating_day" => {
  if (
    value === "public_holiday"
    || value === "special_closure"
    || value === "special_operating_day"
  ) {
    return value;
  }
  throw new Error(
    `ENERGYIQ_OPERATING_EXCEPTION_CLASSIFICATION_INVALID:${entryIndex}:${exceptionIndex}`,
  );
};

const parseTemplateDraftDocument = (value: unknown): EnergyIqTemplateDraftDocument => {
  const document = requireRecord(value, "ENERGYIQ_TEMPLATE_DOCUMENT_INVALID");
  if (!Array.isArray(document.templates)) throw new Error("ENERGYIQ_TEMPLATE_DOCUMENT_INVALID");
  if (document.schema_version !== undefined && document.schema_version !== 2) {
    throw new Error("ENERGYIQ_TEMPLATE_SCHEMA_VERSION_INVALID");
  }
  return {
    schema_version: 2,
    templates: document.templates.map((value, templateIndex) => {
      const template = requireRecord(value, `ENERGYIQ_TEMPLATE_INVALID:${templateIndex}`);
      if (!Array.isArray(template.components)) {
        throw new Error(`ENERGYIQ_TEMPLATE_COMPONENTS_INVALID:${templateIndex}`);
      }
      const targetKind = template.target_kind;
      if (targetKind !== "project" && targetKind !== "tier") {
        throw new Error(`ENERGYIQ_TEMPLATE_TARGET_INVALID:${templateIndex}`);
      }
      const tierDefinitionId = optionalString(template.tier_definition_id);
      const sections = Array.isArray(template.sections)
        ? template.sections.map((value, sectionIndex) => {
            const section = requireRecord(value, `ENERGYIQ_TEMPLATE_SECTION_INVALID:${templateIndex}:${sectionIndex}`);
            const description = optionalString(section.description);
            return {
              section_id: requireNonEmptyString(section.section_id, `ENERGYIQ_TEMPLATE_SECTION_ID_REQUIRED:${templateIndex}:${sectionIndex}`),
              title: requireNonEmptyString(section.title, `ENERGYIQ_TEMPLATE_SECTION_TITLE_REQUIRED:${templateIndex}:${sectionIndex}`),
              navigation_label: requireNonEmptyString(section.navigation_label, `ENERGYIQ_TEMPLATE_SECTION_NAVIGATION_REQUIRED:${templateIndex}:${sectionIndex}`),
              ...(description ? { description } : {}),
            };
          })
        : undefined;
      return {
        template_id: requireNonEmptyString(template.template_id, `ENERGYIQ_TEMPLATE_ID_REQUIRED:${templateIndex}`),
        target_kind: targetKind,
        ...(tierDefinitionId ? { tier_definition_id: tierDefinitionId } : {}),
        ...(sections ? { sections } : {}),
        components: template.components.map((value, componentIndex) => {
          const component = requireRecord(
            value,
            `ENERGYIQ_TEMPLATE_COMPONENT_INVALID:${templateIndex}:${componentIndex}`,
          );
          const placementId = optionalString(component.placement_id);
          const sectionId = optionalString(component.section_id);
          const layout = component.layout === undefined
            ? undefined
            : parseTemplateLayout(component.layout, templateIndex, componentIndex);
          const presentation = component.presentation === undefined
            ? undefined
            : parseTemplatePresentation(component.presentation, templateIndex, componentIndex);
          return {
            ...(placementId ? { placement_id: placementId } : {}),
            component_revision_id: requireNonEmptyString(
              component.component_revision_id,
              `ENERGYIQ_TEMPLATE_COMPONENT_ID_REQUIRED:${templateIndex}:${componentIndex}`,
            ),
            enabled: component.enabled === true,
            ...(sectionId ? { section_id: sectionId } : {}),
            ...(layout ? { layout } : {}),
            ...(presentation ? { presentation } : {}),
          };
        }),
      };
    }),
  };
};

const parseTemplateLayout = (
  value: unknown,
  templateIndex: number,
  componentIndex: number,
): NonNullable<EnergyIqTemplateDraftDocument["templates"][number]["components"][number]["layout"]> => {
  const layout = requireRecord(value, `ENERGYIQ_TEMPLATE_LAYOUT_INVALID:${templateIndex}:${componentIndex}`);
  const span = layout.span;
  const height = layout.height;
  if (span !== 4 && span !== 6 && span !== 8 && span !== 12) {
    throw new Error(`ENERGYIQ_TEMPLATE_LAYOUT_SPAN_INVALID:${templateIndex}:${componentIndex}`);
  }
  if (height !== "compact" && height !== "standard" && height !== "tall") {
    throw new Error(`ENERGYIQ_TEMPLATE_LAYOUT_HEIGHT_INVALID:${templateIndex}:${componentIndex}`);
  }
  return { span, height };
};

const parseTemplatePresentation = (
  value: unknown,
  templateIndex: number,
  componentIndex: number,
): NonNullable<EnergyIqTemplateDraftDocument["templates"][number]["components"][number]["presentation"]> => {
  const presentation = requireRecord(value, `ENERGYIQ_TEMPLATE_PRESENTATION_INVALID:${templateIndex}:${componentIndex}`);
  const visualPreset = presentation.visual_preset;
  const density = presentation.density;
  const tone = presentation.tone;
  const limit = requireInteger(presentation.limit, `ENERGYIQ_TEMPLATE_LIMIT_REQUIRED:${templateIndex}:${componentIndex}`);
  if (visualPreset !== "auto" && visualPreset !== "cards" && visualPreset !== "bar" && visualPreset !== "area" && visualPreset !== "table" && visualPreset !== "list") {
    throw new Error(`ENERGYIQ_TEMPLATE_VISUAL_PRESET_INVALID:${templateIndex}:${componentIndex}`);
  }
  if (density !== "comfortable" && density !== "compact") {
    throw new Error(`ENERGYIQ_TEMPLATE_DENSITY_INVALID:${templateIndex}:${componentIndex}`);
  }
  if (tone !== "default" && tone !== "highlight" && tone !== "quiet") {
    throw new Error(`ENERGYIQ_TEMPLATE_TONE_INVALID:${templateIndex}:${componentIndex}`);
  }
  const title = optionalString(presentation.title);
  const description = optionalString(presentation.description);
  return {
    visual_preset: visualPreset,
    density,
    tone,
    show_legend: presentation.show_legend === true,
    limit,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
};

/** Most light points one meter can feed; matches the meter form. */
const MAX_METER_LIGHT_COUNT = 9999;

const parseMeterPresentation = (value: unknown) => {
  const presentation = requireRecord(value, "ENERGYIQ_METER_PRESENTATION_INVALID");
  return Object.fromEntries(["device_name", "circuit_name", "group", "not_in_use", "off_with_lights", "short_name", "panel", "always_on", "light_count", "never_used", "occasional_use"].flatMap(key => {
    if (presentation[key] === undefined) return [];
    if (typeof presentation[key] !== "string") throw new Error(`ENERGYIQ_METER_PRESENTATION_INVALID:${key}`);
    const label = presentation[key].trim().slice(0, 160);
    // Always on and should never use power are yes/no: "true" keeps them, anything else (an unticked box) leaves them out.
    if (key === "always_on" || key === "never_used" || key === "occasional_use") return label === "true" ? [[key, label]] : [];
    if (key === "light_count" && label) {
      const count = /^\d+$/u.test(label) ? Number(label) : Number.NaN;
      if (!(count >= 1 && count <= MAX_METER_LIGHT_COUNT)) throw new Error(`ENERGYIQ_METER_PRESENTATION_INVALID:${key}`);
      return [[key, String(count)]];
    }
    return label ? [[key, label]] : [];
  }));
};

const parseMeterMappingDraft = (
  value: unknown
): NonNullable<EnergyIqProjectSetupDocument["meter_mapping"]> => {
  const mapping = requireRecord(value, "ENERGYIQ_METER_MAPPING_INVALID");
  if (!Array.isArray(mapping.rows)) {
    throw new Error("ENERGYIQ_METER_MAPPING_ROWS_INVALID");
  }
  if (mapping.schema_version !== 2) {
    throw new Error("ENERGYIQ_METER_MAPPING_SCHEMA_UNSUPPORTED");
  }
  return {
    schema_version: 2,
    source_kind: mapping.source_kind === "tuya" ? "tuya" : "excel",
    confirmed: mapping.confirmed === true,
    rows: mapping.rows.map((value, index) => {
      const row = requireRecord(value, `ENERGYIQ_METER_MAPPING_ROW_INVALID:${index}`);
      const category = row.category;
      const coverage = row.coverage;
      const meterRole = row.meter_role;
      const aggregationUsage = row.aggregation_usage;
      if (row.resource !== "electricity" && row.resource !== "water") {
        throw new Error(`ENERGYIQ_METER_RESOURCE_INVALID:${index}`);
      }
      if (category !== "overall" && category !== "load" && category !== "light" && category !== "aircon" && category !== "it" && category !== "kitchen" && category !== "plug" && category !== "other") {
        throw new Error(`ENERGYIQ_METER_CATEGORY_INVALID:${index}`);
      }
      if (coverage !== "whole" && coverage !== "partial" && coverage !== "reference") {
        throw new Error(`ENERGYIQ_METER_COVERAGE_INVALID:${index}`);
      }
      if (meterRole !== "total" && meterRole !== "component" && meterRole !== "standalone") {
        throw new Error(`ENERGYIQ_METER_ROLE_INVALID:${index}`);
      }
      if (aggregationUsage !== "official" && aggregationUsage !== "excluded") {
        throw new Error(`ENERGYIQ_AGGREGATION_USAGE_INVALID:${index}`);
      }
      return {
        id: requireNonEmptyString(row.id, `ENERGYIQ_METER_MAPPING_ID_REQUIRED:${index}`),
        source_label: requireNonEmptyString(row.source_label, `ENERGYIQ_SOURCE_LABEL_REQUIRED:${index}`),
        scope_id: requireNonEmptyString(row.scope_id, `ENERGYIQ_METER_SCOPE_REQUIRED:${index}`),
        ...(typeof row.navigation_scope_id === "string" && row.navigation_scope_id.trim()
          ? { navigation_scope_id: row.navigation_scope_id.trim() }
          : {}),
        display_name: requireNonEmptyString(row.display_name, `ENERGYIQ_METER_NAME_REQUIRED:${index}`),
        ...(row.presentation === undefined ? {} : { presentation: parseMeterPresentation(row.presentation) }),
        resource: row.resource,
        category,
        coverage,
        meter_role: meterRole,
        aggregation_usage: aggregationUsage
      };
    }),
    ...(Array.isArray(mapping.official_aggregation_routes) ? {
      official_aggregation_routes: mapping.official_aggregation_routes.map((value, index) => {
        const route = requireRecord(value, `ENERGYIQ_OFFICIAL_ROUTE_INVALID:${index}`);
        if (!Array.isArray(route.meter_point_ids)) {
          throw new Error(`ENERGYIQ_OFFICIAL_ROUTE_METERS_INVALID:${index}`);
        }
        const category = route.category;
        if (route.resource !== "electricity" && route.resource !== "water") {
          throw new Error(`ENERGYIQ_OFFICIAL_ROUTE_RESOURCE_INVALID:${index}`);
        }
        if (category !== "overall" && category !== "load" && category !== "light" && category !== "aircon" && category !== "it" && category !== "kitchen" && category !== "plug" && category !== "other") {
          throw new Error(`ENERGYIQ_OFFICIAL_ROUTE_CATEGORY_INVALID:${index}`);
        }
        return {
          scope_id: requireNonEmptyString(route.scope_id, `ENERGYIQ_OFFICIAL_ROUTE_SCOPE_REQUIRED:${index}`),
          resource: route.resource,
          category,
          meter_point_ids: route.meter_point_ids.map((meterPointId, memberIndex) =>
            requireNonEmptyString(meterPointId, `ENERGYIQ_OFFICIAL_ROUTE_METER_REQUIRED:${index}:${memberIndex}`))
        };
      })
    } : {}),
    ...(Array.isArray(mapping.virtual_meters) ? {
      virtual_meters: mapping.virtual_meters.map((value, index) => {
        const virtualMeter = requireRecord(value, `ENERGYIQ_VIRTUAL_METER_INVALID:${index}`);
        if (!Array.isArray(virtualMeter.terms)) {
          throw new Error(`ENERGYIQ_VIRTUAL_METER_TERMS_INVALID:${index}`);
        }
        const category = virtualMeter.category;
        if (category !== "overall" && category !== "load" && category !== "light" && category !== "aircon" && category !== "it" && category !== "kitchen" && category !== "plug" && category !== "other") {
          throw new Error(`ENERGYIQ_VIRTUAL_METER_CATEGORY_INVALID:${index}`);
        }
        return {
          id: requireNonEmptyString(virtualMeter.id, `ENERGYIQ_VIRTUAL_METER_ID_REQUIRED:${index}`),
          display_name: requireNonEmptyString(virtualMeter.display_name, `ENERGYIQ_VIRTUAL_METER_NAME_REQUIRED:${index}`),
          ...(virtualMeter.presentation === undefined ? {} : { presentation: parseMeterPresentation(virtualMeter.presentation) }),
          scope_id: requireNonEmptyString(virtualMeter.scope_id, `ENERGYIQ_VIRTUAL_METER_SCOPE_REQUIRED:${index}`),
          resource: virtualMeter.resource === "water" ? "water" as const : "electricity" as const,
          category,
          terms: virtualMeter.terms.map((value, termIndex) => {
            const term = requireRecord(value, `ENERGYIQ_VIRTUAL_METER_TERM_INVALID:${index}:${termIndex}`);
            return {
              mapping_row_id: requireNonEmptyString(term.mapping_row_id, `ENERGYIQ_VIRTUAL_METER_TERM_ID_REQUIRED:${index}:${termIndex}`),
              coefficient: term.coefficient === -1 ? -1 as const : 1 as const
            };
          })
        };
      })
    } : {})
  };
};

const requireRecord = (
  value: unknown,
  message = "ENERGYIQ_INVALID_BODY"
): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error(message);
  }
  return value;
};

const requireNonEmptyString = (value: unknown, message: string): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(message);
  }
  return value.trim();
};

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const requireTuyaEpochMilliseconds = (value: unknown, message: string): number => {
  const epoch = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Date.parse(value)
      : Number.NaN;
  if (!Number.isSafeInteger(epoch) || epoch <= 0) throw new Error(message);
  return epoch;
};

const requirePositiveNumber = (value: unknown, message: string): number => {
  const number = optionalNumber(value);
  if (number === undefined || number <= 0) throw new Error(message);
  return number;
};

const requireInteger = (value: unknown, message: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(message);
  }
  return value;
};

const requireNonNegativeInteger = (value: unknown, message: string): number => {
  const integer = requireInteger(value, message);
  if (integer < 0) throw new Error(message);
  return integer;
};

const requireAdditionalEvaluationPin = (body: Record<string, unknown>) => ({
  dataSnapshotId: requireNonEmptyString(
    body.dataSnapshotId,
    "ENERGYIQ_ADDITIONAL_EVALUATION_SNAPSHOT_REQUIRED",
  ),
  projectReleaseId: requireNonEmptyString(
    body.projectReleaseId,
    "ENERGYIQ_ADDITIONAL_EVALUATION_RELEASE_REQUIRED",
  ),
  from: requireNonEmptyString(body.from, "ENERGYIQ_ADDITIONAL_EVALUATION_PERIOD_FROM_REQUIRED"),
  to: requireNonEmptyString(body.to, "ENERGYIQ_ADDITIONAL_EVALUATION_PERIOD_TO_REQUIRED"),
});

const requireAdditionalEvaluationScores = (value: unknown): AdditionalAiInsightHumanScores => {
  const scores = requireRecord(value, "ENERGYIQ_ADDITIONAL_EVALUATION_SCORES_REQUIRED");
  const names = [
    "newAngle",
    "relevance",
    "clarity",
    "worthExploring",
    "epistemicHonesty",
    "userValue",
  ] as const;
  return Object.fromEntries(names.map((name) => {
    const score = requireInteger(scores[name], `ENERGYIQ_ADDITIONAL_EVALUATION_SCORE_INVALID:${name}`);
    if (score < 1 || score > 5) {
      throw new Error(`ENERGYIQ_ADDITIONAL_EVALUATION_SCORE_INVALID:${name}`);
    }
    return [name, score];
  })) as AdditionalAiInsightHumanScores;
};

const requireAdditionalEvaluationContentUsefulness = (
  value: unknown,
): AdditionalAiInsightEvaluationHumanReview["contentUsefulness"] => {
  const content = requireRecord(value, "ENERGYIQ_ADDITIONAL_EVALUATION_CONTENT_USEFULNESS_REQUIRED");
  const summary = requireRecord(
    content.summary,
    "ENERGYIQ_ADDITIONAL_EVALUATION_SUMMARY_USEFULNESS_REQUIRED",
  );
  const parsedSummary = summary.applicable === false
    ? { applicable: false as const }
    : {
      applicable: true as const,
      score: requireAdditionalEvaluationUsefulnessScore(
        summary.score,
        "ENERGYIQ_ADDITIONAL_EVALUATION_SUMMARY_USEFULNESS_INVALID",
      ),
    };
  if (!Array.isArray(content.insights)) {
    throw new Error("ENERGYIQ_ADDITIONAL_EVALUATION_INSIGHT_USEFULNESS_REQUIRED");
  }
  return {
    summary: parsedSummary,
    insights: content.insights.map((value, index) => {
      const insight = requireRecord(
        value,
        `ENERGYIQ_ADDITIONAL_EVALUATION_INSIGHT_USEFULNESS_INVALID:${index}`,
      );
      return {
        reviewFindingToken: requireNonEmptyString(
          insight.reviewFindingToken,
          `ENERGYIQ_ADDITIONAL_EVALUATION_INSIGHT_TOKEN_REQUIRED:${index}`,
        ),
        score: requireAdditionalEvaluationUsefulnessScore(
          insight.score,
          `ENERGYIQ_ADDITIONAL_EVALUATION_INSIGHT_USEFULNESS_INVALID:${index}`,
        ),
      };
    }),
  };
};

const requireAdditionalEvaluationUsefulnessScore = (value: unknown, message: string): number => {
  const score = requireInteger(value, message);
  if (score < 1 || score > 5) throw new Error(message);
  return score;
};

const toAdditionalEvaluationSummary = (evaluation: AdditionalAiInsightEvaluationBatch) => ({
  evaluationId: evaluation.evaluationId,
  status: evaluation.status,
  target: {
    dataSnapshotId: evaluation.target.dataSnapshotId,
    projectReleaseId: evaluation.target.projectReleaseId,
    analysisPeriod: evaluation.target.analysisPeriod,
  },
  completedAttemptCount: evaluation.attempts.filter(({ status }) => status === "completed").length,
  failedAttemptCount: evaluation.attempts.filter(({ status }) => status === "failed").length,
  humanReviewedCount: evaluation.attempts.filter((attempt) => (
    attempt.status === "completed" && attempt.humanReview !== undefined
  )).length,
  ...(evaluation.approval ? { approval: evaluation.approval } : {}),
  ...(evaluation.publication ? { publication: evaluation.publication } : {}),
  createdAt: evaluation.createdAt,
  updatedAt: evaluation.updatedAt,
});

const toAdditionalTransitionSummary = (transition: AdditionalAiInsightTransitionEvaluationRecord) => ({
  transitionId: transition.transitionId,
  status: transition.status,
  previousSnapshotId: transition.previousTarget.dataSnapshotId,
  currentSnapshotId: transition.currentTarget.dataSnapshotId,
  ...(transition.status === "completed"
    ? {
      outcomeCount: transition.outcomes.length,
      outcomeCounts: Object.fromEntries(
        ["new", "changed", "still-supported", "resolved", "no-material-change"].map((kind) => [
          kind,
          transition.outcomes.filter(({ transition: outcome }) => outcome === kind).length,
        ]),
      ),
    }
    : transition.status === "failed"
      ? { errorCode: transition.errorCode, failureStage: transition.failureStage }
      : {}),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Shared lifecycle entry points: browser Admin and bound Agent use the same publication pipeline. */
export async function materializeAgentProjectSource(context: Required<ConfigApiContext>, projectId: string, batchId: string, dependencies: EnergyApiDependencies = DEFAULT_ENERGY_API_DEPENDENCIES, sourceManifestSha256?: readonly string[]): Promise<ConfigApiResponse> {
  const user = context.metadataStore.users.getById({user_id: context.userId});
  requireEnergyAdminProject(context, user, projectId);
        let overviewProjection: Awaited<ReturnType<typeof materializeCurrentProjectOverviewProjection>>
          | undefined;
        const materialized = await publishEnergyProjectManifestAtomically({
          readingsOnly: !resolveProjectOverviewProfile(context.metadataStore, projectId),
          materialization: {
            context,
            userId: user.id,
            projectId,
            requestedBatchId: batchId,
            ...(sourceManifestSha256 ? { sourceManifestSha256 } : {}),
          },
          publishProjection: async (_candidate, beforePublish) => {
            overviewProjection = await materializeConfiguredCurrentOverview({
              context,
              dependencies,
              user,
              projectId,
              beforePublish,
            });
            if (!overviewProjection?.contextPackage.projectionRef?.trim()) {
              throw new Error("ENERGYIQ_OVERVIEW_PROJECTION_NOT_READY");
            }
            return { projectionRef: overviewProjection.contextPackage.projectionRef };
          },
        });
        const analysisContextPrewarm = await prewarmConfiguredAnalysisContext({
          context,
          dependencies,
          user,
          projectId,
          trigger: "import",
        });
        const overviewAiDelivery = await generateOverviewAiAfterProjectMutation({
          context,
          projectId,
          user,
          operation: "materialization",
          ...(overviewProjection ? { htmlSlotSnapshot: overviewProjection.contextPackage.snapshot } : {}),
        });
        return {
          status: 200,
          body: createSuccessResult({
            batch: toEnergyImportBatchDto(materialized.batch),
            dataSnapshot: toEnergyDataSnapshotDto(materialized.snapshot),
            readiness: await createProjectDataReadiness(context, projectId, materialized.document),
            duplicate: materialized.duplicate,
            ...(overviewProjection ? {
              overviewProjection: {
                changed: overviewProjection.changed,
                identity: overviewProjection.contextPackage.identity,
                evidenceRefs: overviewProjection.contextPackage.evidenceRefs,
              },
            } : {}),
            analysisContextPrewarm: toAnalysisContextPrewarmReadModel(analysisContextPrewarm),
            ...(materialized.timings ? { materializationTimings: materialized.timings } : {}),
            ...overviewAiDelivery,
          }),
        };
}
/**
 * Makes saved Facility changes live straight away: publishes the current setup draft, rate and calendar with the
 * project's current template, metric and rule settings, exactly as Review & Publish would, without a separate review.
 */
export async function applyProjectChangesNow(context: Required<ConfigApiContext>, projectId: string, dependencies: EnergyApiDependencies = DEFAULT_ENERGY_API_DEPENDENCIES): Promise<ConfigApiResponse> {
  const user = context.metadataStore.users.getById({ user_id: context.userId });
  requireEnergyAdminProject(context, user, projectId);
  await rebuildReadingsForChangedMeters(context, projectId, user.id, dependencies);
  const draft = context.metadataStore.energyIq.projectSetup.getDraft({ project_id: projectId, user_id: user.id });
  const tierDefinitionIds = [...draft.document.tiers].sort((left, right) => right.ordinal - left.ordinal).map((tier) => tier.id);
  return publishAgentProjectSetup(context, projectId, {
    expectedRevision: draft.revision,
    expectedTemplateDraftRevision: context.metadataStore.energyIq.templates.getProjectDraft({ project_id: projectId, tier_definition_ids: tierDefinitionIds }).revision,
    expectedMetricConfigRevision: context.metadataStore.energyIq.metrics.getProjectConfig(projectId).revision,
    expectedRuleConfigRevision: context.metadataStore.energyIq.rules.getProjectConfig(projectId).revision,
  }, dependencies);
}

/**
 * Moving a meter or changing its type changes how its readings are stored, so the stored readings no longer match the
 * saved setup. Rebuild them under the saved setup first, as uploading data does. Any other reason the data is not
 * ready still stops the change with that reason.
 */
async function rebuildReadingsForChangedMeters(context: Required<ConfigApiContext>, projectId: string, userId: string, dependencies: EnergyApiDependencies): Promise<void> {
  const draft = context.metadataStore.energyIq.projectSetup.getDraft({ project_id: projectId, user_id: userId });
  const readiness = await createProjectDataReadiness(context, projectId, draft.document);
  if (readiness.ready || !readiness.blockingReasons.length
    || readiness.blockingReasons.some((reason) => reason !== "SNAPSHOT_MAPPING_MISMATCH")) return;
  // A live Tuya site's readings are the ones its last sync kept, as the readiness check above reads them.
  const runtimeState = context.metadataStore.energyIq.sourceSync.findState({ project_id: projectId, source_kind: "tuya" });
  const sourceManifestSha256 = runtimeState?.active_source_sha256.length ? runtimeState.active_source_sha256 : undefined;
  const document = sourceManifestSha256
    ? { ...draft.document, source_manifest: createEnergyIqSourceManifest(sourceManifestSha256, true) }
    : draft.document;
  const latest = activeEnergyIqImportBatches(context.metadataStore.energyIq.listImportBatches(projectId), document)
    .filter((batch) => batch.status === "materialized")
    .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
  if (!latest) return;
  try {
    await materializeAgentProjectSource(context, projectId, latest.id, dependencies, sourceManifestSha256);
  } catch (error) {
    // Publishing below then stops with the usual "data not ready" reason; the log keeps why the rebuild failed.
    console.warn(`[apply] readings rebuild failed project=${projectId} code=${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function publishAgentProjectSetup(context: Required<ConfigApiContext>, projectId: string, body: Record<string, unknown>, dependencies: EnergyApiDependencies = DEFAULT_ENERGY_API_DEPENDENCIES): Promise<ConfigApiResponse> {
  const user = context.metadataStore.users.getById({user_id: context.userId});
  requireEnergyAdminProject(context, user, projectId);
        const draft = context.metadataStore.energyIq.projectSetup.getDraft({
          project_id: projectId,
          user_id: user.id,
        });
        await requireProjectOverviewReleaseRules(context, projectId, user, dependencies);
        const readiness = await createProjectDataReadiness(context, projectId, draft.document);
        if (readiness.requiresFormalData && !readiness.ready) {
          throw new Error(`ENERGYIQ_PROJECT_DATA_NOT_READY:${readiness.blockingReasons.join(",")}`);
        }
        const publication = await withRecoveredEnergyProjectPublicationLock({
          context,
          userId: user.id,
          projectId,
        }, async () => {
          const published = context.metadataStore.energyIq.projectSetup.publishDraft({
            project_id: projectId,
            expected_revision: requireInteger(body.expectedRevision, "ENERGYIQ_SETUP_REVISION_REQUIRED"),
            user_id: user.id,
            expected_template_draft_revision: requireInteger(
              body.expectedTemplateDraftRevision,
              "ENERGYIQ_TEMPLATE_DRAFT_REVISION_REQUIRED",
            ),
            expected_metric_config_revision: requireInteger(
              body.expectedMetricConfigRevision,
              "ENERGYIQ_METRIC_CONFIG_REVISION_REQUIRED",
            ),
            expected_rule_config_revision: requireInteger(
              body.expectedRuleConfigRevision,
              "ENERGYIQ_RULE_CONFIG_REVISION_REQUIRED",
            ),
          });
          const overviewProjection = await materializeConfiguredCurrentOverview({
            context,
            dependencies,
            user,
            projectId,
          });
          return { published, overviewProjection };
        });
        const { published, overviewProjection } = publication;
        const analysisContextPrewarm = await prewarmConfiguredAnalysisContext({
          context,
          dependencies,
          user,
          projectId,
          trigger: "publish",
        });
        const overviewAiDelivery = await generateOverviewAiAfterProjectMutation({
          context,
          projectId,
          user,
          operation: "Project publish",
          ...(overviewProjection ? { htmlSlotSnapshot: overviewProjection.contextPackage.snapshot } : {}),
        });
        return {
          status: 200,
          body: createSuccessResult({
            ...published,
            project: context.metadataStore.energyIq.getProject(projectId),
            ...(overviewProjection ? {
              overviewProjection: {
                changed: overviewProjection.changed,
                identity: overviewProjection.contextPackage.identity,
                evidenceRefs: overviewProjection.contextPackage.evidenceRefs,
              },
            } : {}),
            analysisContextPrewarm: toAnalysisContextPrewarmReadModel(analysisContextPrewarm),
            ...overviewAiDelivery,
          })
        };
}

/** Register a readings file (Excel, or CSV with the same columns) as an import batch; the same bytes reuse the batch. */
const createReadingsImportBatch = async (
  context: Required<ConfigApiContext>,
  project: { workspace_id: string; id: string },
  user: { id: string },
  /** `tuya`: Tuya's own report logs (Start from Tuya), materialized like the daily update's imports. */
  file: { filename: string; content: Buffer; mimeType: string; kind?: "excel" | "tuya" },
) => {
  const sourceSha256 = createHash("sha256").update(file.content).digest("hex");
  const existing = context.metadataStore.energyIq.findImportBatchBySha({
    project_id: project.id,
    source_sha256: sourceSha256,
  });
  if (existing) return { batch: existing, duplicate: true };
  const tuya = file.kind === "tuya";
  const inspection = tuya ? inspectEnergyTuyaArtifact(file.content) : await inspectEnergyExcelWorkbook(file.content);
  const fileRef = context.fileAssetService.createRef({
    user_id: user.id,
    workspace_id: project.workspace_id,
    filename: file.filename,
    content: file.content,
    declared_mime_type: file.mimeType,
    source: tuya ? "artifact" : "upload",
    metadata: { purpose: "energyiq_import", projectId: project.id, ...(tuya ? { provider: "tuya" } : {}) },
  });
  const batch = context.metadataStore.energyIq.createImportBatch({
    id: `energy-import-${randomUUID()}`,
    workspace_id: project.workspace_id,
    project_id: project.id,
    source_kind: tuya ? "tuya" : "excel",
    source_sha256: sourceSha256,
    filename: file.filename,
    file_asset_ref_id: fileRef.ref.id,
    status: "inspected",
    inspection,
    created_by: user.id,
  });
  return { batch, duplicate: false };
};

/** The window of an on-demand Tuya fetch without explicit times: the scheduled window, reaching back a week like a normal night. */
const manualTuyaSyncWindow = (watermarkMs: number | undefined) => {
  const nowMs = Date.now();
  const earliestStartMs = oldestRetainedTuyaReadingMs(nowMs);
  const window = resolveScheduledTuyaSyncWindow({
    nowMs,
    earliestStartMs,
    ...(watermarkMs === undefined ? {} : { watermarkMs }),
  });
  return window && watermarkMs !== undefined ? extendTuyaSyncWindowForLateReadings(window, earliestStartMs) : window;
};
