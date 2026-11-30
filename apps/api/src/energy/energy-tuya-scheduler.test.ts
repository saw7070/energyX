import { LocalDataGateway, readEnergyFactProjectState } from "@datafoundry/data-gateway";
import { LocalFileAssetService } from "@datafoundry/files";
import { createMetadataStore } from "@datafoundry/metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createBackgroundJobRegistry } from "../observability/background-jobs.js";
import type { ConfigApiContext } from "../routes/types.js";
import { ensureEnergyIqBootstrap } from "./energy-bootstrap.js";
import {
  createEnergyTuyaDailyScheduler,
  resolveNextSingaporeLocalHour,
  resolveNextTuyaSyncDelay,
  TUYA_SYNC_HOURLY_RETRIES,
} from "./energy-tuya-scheduler.js";
import { getDuckDbDatabase } from "../../../../packages/data-gateway/src/duckdb-database-cache.js";
import { oldestRetainedTuyaReadingMs } from "./energy-tuya-sync-runner.js";
import { resolveEnergyTuyaProjectConnector } from "./energy-tuya-connector.js";
import {
  TUYA_REPORT_LOG_ARTIFACT_VERSION,
  TUYA_SINGAPORE_ENDPOINT,
  type TuyaReportLogArtifact,
} from "./tuya-openapi-client.js";
import {
  TUYA_OFFICE_EXAMPLE_DEVICE_BINDINGS,
  TUYA_OFFICE_PROJECT_ID,
  TUYA_OFFICE_WORKSPACE_ID,
} from "./tuya-office-project.js";

describe("Tuya daily scheduler", () => {
  it("schedules the next 01:00 in Singapore", () => {
    expect(resolveNextSingaporeLocalHour(Date.parse("2026-08-20T16:30:00.000Z"), 1))
      .toBe(Date.parse("2026-08-20T17:00:00.000Z"));
    expect(resolveNextSingaporeLocalHour(Date.parse("2026-08-20T18:00:00.000Z"), 1))
      .toBe(Date.parse("2026-08-21T17:00:00.000Z"));
  });

  it("tries a failed night again each hour a few times, then waits for the next day", () => {
    // 02:30 in Singapore, daily hour 01:00.
    const nowMs = Date.parse("2026-08-20T18:30:00.000Z");
    const nextDay = resolveNextSingaporeLocalHour(nowMs, 1) - nowMs;
    let retriesLeft = TUYA_SYNC_HOURLY_RETRIES;
    const delays: number[] = [];
    for (let attempt = 0; attempt <= TUYA_SYNC_HOURLY_RETRIES; attempt += 1) {
      const next = resolveNextTuyaSyncDelay({ result: "failed", retriesLeft, nowMs, localHour: 1 });
      delays.push(next.delayMs);
      retriesLeft = next.retriesLeft;
    }
    expect(delays).toEqual([3_600_000, 3_600_000, 3_600_000, nextDay]);
    // Waiting for the next day restores the retries, and a run that worked goes straight back to the daily hour.
    expect(retriesLeft).toBe(TUYA_SYNC_HOURLY_RETRIES);
    expect(resolveNextTuyaSyncDelay({ result: "succeeded", retriesLeft: 1, nowMs, localHour: 1 }))
      .toEqual({ delayMs: nextDay, retriesLeft: TUYA_SYNC_HOURLY_RETRIES });
    expect(resolveNextTuyaSyncDelay({ result: undefined, retriesLeft: 0, nowMs, localHour: 1 }).delayMs).toBe(nextDay);
  });

  it("contains a dynamic Connector resolution failure instead of rejecting the process task", async () => {
    const sync = vi.fn();
    const scheduler = createEnergyTuyaDailyScheduler({
      enabled: true,
      localHour: 1,
      actorUserId: "dev-user",
      context: {} as Required<ConfigApiContext>,
      resolveConnector: () => { throw new Error("ENERGYIQ_TUYA_CONNECTOR_REVISION_MISMATCH"); },
      syncTuyaEnergyReadings: sync,
      now: () => Date.parse("2026-08-21T18:00:00.000Z"),
    });

    await expect(scheduler.runIfDue()).resolves.toBe("failed");
    expect(sync).not.toHaveBeenCalled();
  });

  it("reports a failed sync to its job, so /ready, /metrics and the operator alert see it", async () => {
    const alerts: string[] = [];
    const jobs = createBackgroundJobRegistry({
      alerts: () => ({ enabled: true, notify: (alert) => { alerts.push(alert.text); return "queued"; }, flush: async () => undefined }),
    });
    const scheduler = createEnergyTuyaDailyScheduler({
      enabled: true,
      localHour: 1,
      actorUserId: "dev-user",
      context: {} as Required<ConfigApiContext>,
      resolveConnector: () => { throw new Error("ENERGYIQ_TUYA_CONNECTOR_REVISION_MISMATCH"); },
      syncTuyaEnergyReadings: vi.fn(),
      now: () => Date.parse("2026-08-21T18:00:00.000Z"),
      job: jobs.define("tuya-sync", { staleAfterMs: 26 * 60 * 60_000 }),
    });
    scheduler.start();
    await scheduler.runIfDue();
    expect(jobs.snapshot()).toEqual([expect.objectContaining({
      name: "tuya-sync",
      status: "failing",
      failing: [expect.objectContaining({ subject: "unresolved", code: "ENERGYIQ_TUYA_CONNECTOR_REVISION_MISMATCH" })],
    })]);
    expect(alerts).toEqual([expect.stringContaining("Background job tuya-sync failed (unresolved): ENERGYIQ_TUYA_CONNECTOR_REVISION_MISMATCH")]);
    await scheduler.stop();
    // A stopped scheduler is no longer watched, so it cannot be reported as stalled.
    expect(jobs.snapshot()).toEqual([]);
  });

  it("steps aside while an administrator has taken the Project over in the app", async () => {
    const sync = vi.fn();
    const resolveConnector = vi.fn();
    const scheduler = createEnergyTuyaDailyScheduler({
      enabled: true,
      localHour: 1,
      actorUserId: "dev-user",
      context: {} as Required<ConfigApiContext>,
      resolveConnector,
      syncTuyaEnergyReadings: sync,
      skip: () => true,
      now: () => Date.parse("2026-08-21T18:00:00.000Z"),
    });

    await expect(scheduler.runIfDue()).resolves.toBe("disabled");
    expect(resolveConnector).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("aborts and drains an in-flight sync before shutdown completes", async () => {
    const root = mkdtempSync(join(tmpdir(), "energy-tuya-scheduler-stop-"));
    const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
    const files = new LocalFileAssetService(metadata, { storageRoot: join(root, "files") });
    try {
      ensureEnergyIqBootstrap(metadata);
      const project = metadata.energyIq.getProject(TUYA_OFFICE_PROJECT_ID);
      const revision = metadata.energyIq.projectSetup.listHierarchyRevisions(project.id)
        .find((candidate) => candidate.id === project.hierarchy_revision_id)!;
      let observedSignal: AbortSignal | undefined;
      const sync = vi.fn((input) => new Promise<never>((_resolve, reject) => {
        observedSignal = input.signal;
        input.signal?.addEventListener("abort", () => reject(new Error("ENERGYIQ_TUYA_REQUEST_ABORTED")), { once: true });
      }));
      const scheduler = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 1,
        actorUserId: "dev-user",
        context: {
          metadataStore: metadata,
          dataGateway: new LocalDataGateway(metadata),
          fileAssetService: files,
          userId: "dev-user",
          workspaceId: TUYA_OFFICE_WORKSPACE_ID,
        } as unknown as Required<ConfigApiContext>,
        resolveConnector: () => ({
          projectId: TUYA_OFFICE_PROJECT_ID,
          workspaceId: TUYA_OFFICE_WORKSPACE_ID,
          hierarchyRevisionId: revision.id,
          hierarchySequence: revision.sequence,
          publishedDocument: JSON.parse(revision.snapshot_json),
          connectorFingerprint: "c".repeat(64),
          devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
          meterPoints: [{ meterPointId: "meter-01", sourceLabel: "Meter 01" }],
          unmatchedMeterPoints: [],
        }),
        syncTuyaEnergyReadings: sync,
        now: () => Date.parse("2026-08-21T18:00:00.000Z"),
      });

      const running = scheduler.runIfDue();
      await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
      await scheduler.stop();
      expect(observedSignal?.aborted).toBe(true);
      await expect(running).resolves.toBe("failed");
    } finally {
      metadata.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("requires an Overview receipt before publishing a scheduled Snapshot", async () => {
    const fixture = schedulerFixture("missing-projection");
    try {
      const projectBefore = fixture.metadata.energyIq.getProject(TUYA_OFFICE_PROJECT_ID);
      const missingProjection = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 1,
        actorUserId: "dev-user",
        context: fixture.context,
        resolveConnector: () => fixture.connector,
        syncTuyaEnergyReadings: async (input) => schedulerArtifact(input.startTime, input.endTime),
        afterMaterialization: async () => undefined,
        now: () => Date.parse("2026-08-21T03:00:00.000Z"),
      });

      await expect(missingProjection.runIfDue()).resolves.toBe("failed");
      expect(fixture.metadata.energyIq.getProject(TUYA_OFFICE_PROJECT_ID).data_snapshot_id)
        .toBe(projectBefore.data_snapshot_id);
      await expect(readEnergyFactProjectState({
        databasePath: fixture.databasePath,
        projectId: TUYA_OFFICE_PROJECT_ID,
      }))
        .resolves.toBeNull();
    } finally {
      fixture.cleanup();
    }
  });

  it("closes a backlog in capped passes so one run cannot outgrow its maintenance window", async () => {
    const fixture = schedulerFixture("backlog-catch-up");
    try {
      const windows: Array<{ startTime: number; endTime: number }> = [];
      const catchUp = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 1,
        actorUserId: "dev-user",
        context: fixture.context,
        resolveConnector: () => fixture.connector,
        syncTuyaEnergyReadings: async (input) => {
          windows.push({ startTime: input.startTime, endTime: input.endTime });
          return schedulerArtifact(input.startTime, input.endTime);
        },
        afterMaterialization: async ({ snapshot }, beforePublish) => {
          await beforePublish({
            persistentDirectory: fixture.root,
            pointerKey: `current:${TUYA_OFFICE_PROJECT_ID}`,
            previousProjectionKey: null,
            candidateProjectionKey: `overview:${snapshot.id}`,
          });
          return { projectionRef: `overview:${snapshot.id}` };
        },
        maxWindowMs: 28 * 3600000,
        catchUpOverlapMs: 4 * 3600000,
        maxCatchUpRuns: 2,
        // This backlog is about pass size, not Tuya's retention: let it reach back the whole month.
        oldestRetainedMs: () => 0,
        now: () => Date.parse("2026-08-21T03:00:00.000Z"),
      });

      await expect(catchUp.runIfDue()).resolves.toBe("succeeded");

      // Without the cap this month-long backlog is one request; each pass now stays inside the cap, and the
      // watermark it commits is where the next pass starts, so an interrupted catch-up keeps its earlier passes.
      expect(windows).toHaveLength(2);
      // Each pass stays at the size node-b's container survives, and still moves a day forward.
      for (const window of windows) expect(window.endTime - window.startTime).toBeLessThanOrEqual(28 * 3600000);
      // Every pass moves forward by most of a day — the first by a little less, because the initial window does
      // not start on a day boundary — so a backlog always closes rather than handing back the same window.
      expect(windows[1]!.startTime - windows[0]!.startTime).toBeGreaterThanOrEqual(20 * 3600000);
      expect(windows[1]!.endTime - windows[0]!.endTime).toBeGreaterThanOrEqual(20 * 3600000);
      expect(fixture.metadata.energyIq.sourceSync.findState({
        project_id: TUYA_OFFICE_PROJECT_ID,
        source_kind: "tuya",
      })!.watermark_ms).toBe(windows[1]!.endTime);
    } finally {
      fixture.cleanup();
    }
  });

  it("recovers after an outage longer than Tuya keeps readings, skipping only the days Tuya has deleted", async () => {
    const fixture = schedulerFixture("retention-gap");
    try {
      const DAY = 86_400_000;
      let nowMs = Date.parse("2026-10-27T03:00:00.000Z");
      const windows: Array<{ startTime: number; endTime: number }> = [];
      // Tuya only keeps the last 7 days and refuses a request that starts before that.
      const retainedArtifact = (startTime: number, endTime: number): TuyaReportLogArtifact => {
        if (startTime < oldestRetainedTuyaReadingMs(nowMs, {})) throw new Error("ENERGYIQ_TUYA_API_ERROR:1109:param is illegal");
        return schedulerArtifact(startTime, endTime);
      };
      const scheduler = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 1,
        actorUserId: "dev-user",
        context: fixture.context,
        resolveConnector: () => fixture.connector,
        syncTuyaEnergyReadings: async (input) => {
          windows.push({ startTime: input.startTime, endTime: input.endTime });
          return retainedArtifact(input.startTime, input.endTime);
        },
        afterMaterialization: async ({ snapshot }, beforePublish) => {
          await beforePublish({
            persistentDirectory: fixture.root,
            pointerKey: `current:${TUYA_OFFICE_PROJECT_ID}`,
            previousProjectionKey: null,
            candidateProjectionKey: `overview:${snapshot.id}`,
          });
          return { projectionRef: `overview:${snapshot.id}` };
        },
        initialLookbackMs: DAY,
        now: () => nowMs,
      });
      await expect(scheduler.runIfDue()).resolves.toBe("succeeded");
      const stalled = fixture.metadata.energyIq.sourceSync.findState({ project_id: TUYA_OFFICE_PROJECT_ID, source_kind: "tuya" })!.watermark_ms!;

      // Ten days pass with no successful sync (the server could not reach Tuya), then the problem is fixed.
      nowMs = Date.parse("2026-11-06T03:00:00.000Z");
      windows.length = 0;
      await expect(scheduler.runIfDue()).resolves.toBe("succeeded");

      // The catch-up starts at the oldest readings Tuya still holds instead of asking again for deleted days.
      expect(windows[0]!.startTime).toBe(oldestRetainedTuyaReadingMs(nowMs, {}));
      expect(stalled).toBeLessThan(windows[0]!.startTime);
      const caughtUp = fixture.metadata.energyIq.sourceSync.findState({ project_id: TUYA_OFFICE_PROJECT_ID, source_kind: "tuya" })!;
      expect(caughtUp.watermark_ms).toBeGreaterThan(stalled);
      expect(caughtUp.watermark_ms).toBe(windows.at(-1)!.endTime);
      expect(caughtUp.last_error_code).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
    // About six capped catch-up passes, each publishing a Snapshot: slower than most tests on a busy machine.
  }, 30_000);

  it("asks again for the last week every normal night, so readings a meter uploads late replace the estimate", async () => {
    const fixture = schedulerFixture("late-readings");
    try {
      const HOUR = 3_600_000;
      // Meter 1 was offline from 06:00 to 12:00 (UTC) on 20 August. At first Tuya has only its running total from
      // before and after; a day later the meter has uploaded the hourly readings it stored meanwhile.
      const outageStart = Date.parse("2026-08-20T06:00:00.000Z");
      const outageEnd = Date.parse("2026-08-20T12:00:00.000Z");
      let uploadedLate = false;
      let nowMs = Date.parse("2026-08-21T03:00:00.000Z");
      const windows: Array<{ startTime: number; endTime: number }> = [];
      const hourlyArtifact = (startTime: number, endTime: number): TuyaReportLogArtifact => ({
        ...schedulerArtifact(startTime, endTime),
        devices: TUYA_OFFICE_EXAMPLE_DEVICE_BINDINGS.map((binding, index) => {
          const logs: Array<{ code: "total_forward_energy"; eventTime: number; value: number }> = [];
          for (let time = Math.ceil(startTime / HOUR) * HOUR; time <= endTime; time += HOUR) {
            if (index === 0 && !uploadedLate && time > outageStart && time < outageEnd) continue;
            // 1 kWh an hour on every meter (scale 2).
            logs.push({ code: "total_forward_energy", eventTime: time, value: 100_000 * (index + 1) + Math.round((time - Date.parse("2026-08-01T00:00:00.000Z")) / HOUR) * 100 });
          }
          return {
            sourceLabel: binding.sourceLabel,
            properties: { totalForwardEnergy: { code: "total_forward_energy", scale: 2, unit: "kw.h" } },
            logs,
          };
        }),
      });
      const scheduler = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 2,
        actorUserId: "dev-user",
        context: fixture.context,
        resolveConnector: () => fixture.connector,
        syncTuyaEnergyReadings: async (input) => {
          windows.push({ startTime: input.startTime, endTime: input.endTime });
          return hourlyArtifact(input.startTime, input.endTime);
        },
        afterMaterialization: async ({ snapshot }, beforePublish) => {
          await beforePublish({
            persistentDirectory: fixture.root,
            pointerKey: `current:${TUYA_OFFICE_PROJECT_ID}`,
            previousProjectionKey: null,
            candidateProjectionKey: `overview:${snapshot.id}`,
          });
          return { projectionRef: `overview:${snapshot.id}` };
        },
        initialLookbackMs: 24 * HOUR,
        now: () => nowMs,
      });
      const estimatedIntervals = async (): Promise<number> => {
        const connection = (await getDuckDbDatabase(fixture.databasePath)).connect();
        try {
          const rows = await new Promise<Array<{ n: unknown }>>((resolve, reject) => connection.all(
            `SELECT COUNT(*) AS n FROM energy_interval_facts WHERE project_id = '${TUYA_OFFICE_PROJECT_ID}' AND quality_status = 'gap'`,
            (error, result) => error ? reject(error) : resolve(result as Array<{ n: unknown }>),
          ));
          return Number(rows[0]!.n);
        } finally {
          await new Promise<void>((resolve) => connection.close(() => resolve()));
        }
      };

      await expect(scheduler.runIfDue()).resolves.toBe("succeeded");
      expect(await estimatedIntervals()).toBeGreaterThan(0);

      // The next night (02:30 in Singapore): one pass that reaches back as far as Tuya keeps readings.
      uploadedLate = true;
      nowMs = Date.parse("2026-08-21T18:30:00.000Z");
      windows.length = 0;
      await expect(scheduler.runIfDue()).resolves.toBe("succeeded");
      expect(windows).toEqual([{ startTime: oldestRetainedTuyaReadingMs(nowMs, {}), endTime: Date.parse("2026-08-21T18:00:00.000Z") }]);
      expect(await estimatedIntervals()).toBe(0);
      expect(fixture.metadata.energyIq.sourceSync.findState({ project_id: TUYA_OFFICE_PROJECT_ID, source_kind: "tuya" })!.watermark_ms)
        .toBe(Date.parse("2026-08-21T18:00:00.000Z"));
    } finally {
      fixture.cleanup();
    }
  }, 60_000);

  it("abandons a run that outlives its deadline instead of holding the source lock", async () => {
    const fixture = schedulerFixture("run-deadline");
    try {
      let observed: AbortSignal | undefined;
      const hung = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 1,
        actorUserId: "dev-user",
        context: fixture.context,
        resolveConnector: () => fixture.connector,
        // A request that never answers: the deadline, not the caller, has to end this.
        syncTuyaEnergyReadings: (input) => new Promise((_resolve, reject) => {
          observed = input.signal;
          input.signal?.addEventListener(
            "abort",
            () => reject(new Error("ENERGYIQ_TUYA_REQUEST_ABORTED")),
            { once: true },
          );
        }),
        runDeadlineMs: 50,
        now: () => Date.parse("2026-08-21T03:00:00.000Z"),
      });

      await expect(hung.runIfDue()).resolves.toBe("failed");
      expect(observed?.aborted).toBe(true);
      // The run is closed out, so the next sync, the backup preflight and a deploy are not blocked behind it.
      expect(fixture.metadata.energyIq.sourceSync.listRuns({
        project_id: TUYA_OFFICE_PROJECT_ID,
        source_kind: "tuya",
        limit: 5,
      }).filter((run) => run.status === "running")).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  it("never rolls back a published Snapshot for post-publication prewarm failure", async () => {
    const fixture = schedulerFixture("prewarm-failure");
    try {
      const afterPublication = vi.fn(async () => {
        throw new Error("ENERGYIQ_AI_PREWARM_FAILED");
      });
      const published = createEnergyTuyaDailyScheduler({
        enabled: true,
        localHour: 1,
        actorUserId: "dev-user",
        context: fixture.context,
        resolveConnector: () => fixture.connector,
        syncTuyaEnergyReadings: async (input) => schedulerArtifact(input.startTime, input.endTime),
        afterMaterialization: async ({ snapshot }, beforePublish) => {
          await beforePublish({
            persistentDirectory: fixture.root,
            pointerKey: `current:${TUYA_OFFICE_PROJECT_ID}`,
            previousProjectionKey: null,
            candidateProjectionKey: `overview:${snapshot.id}`,
          });
          return { projectionRef: `overview:${snapshot.id}` };
        },
        afterPublication,
        // One pass: this case is about the prewarm failure, not about closing the backlog behind it.
        maxCatchUpRuns: 1,
        now: () => Date.parse("2026-08-21T03:00:00.000Z"),
      });

      await expect(published.runIfDue()).resolves.toBe("succeeded");
      const currentSnapshot = fixture.metadata.energyIq.findCurrentDataSnapshot(TUYA_OFFICE_PROJECT_ID);
      expect(currentSnapshot).toBeDefined();
      await expect(readEnergyFactProjectState({
        databasePath: fixture.databasePath,
        projectId: TUYA_OFFICE_PROJECT_ID,
      }))
        .resolves.toMatchObject({ dataSnapshotId: currentSnapshot!.id });
      expect(afterPublication).toHaveBeenCalledTimes(1);
      expect(fixture.metadata.energyIq.sourceSync.findState({
        project_id: TUYA_OFFICE_PROJECT_ID,
        source_kind: "tuya",
      })).toMatchObject({ last_data_snapshot_id: currentSnapshot!.id });
    } finally {
      fixture.cleanup();
    }
  });
});

const schedulerFixture = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), `energy-tuya-scheduler-${name}-`));
  const previousDuckDbPath = process.env.ENERGYIQ_DUCKDB_PATH;
  const databasePath = join(root, "energy.duckdb");
  process.env.ENERGYIQ_DUCKDB_PATH = databasePath;
  const metadata = createMetadataStore({ database_path: join(root, "metadata.sqlite") });
  const files = new LocalFileAssetService(metadata, { storageRoot: join(root, "files") });
  ensureEnergyIqBootstrap(metadata);
  const context = {
    metadataStore: metadata,
    dataGateway: new LocalDataGateway(metadata),
    fileAssetService: files,
    userId: "dev-user",
    workspaceId: TUYA_OFFICE_WORKSPACE_ID,
  } as unknown as Required<ConfigApiContext>;
  return {
    root,
    databasePath,
    metadata,
    context,
    connector: schedulerConnector(metadata),
    cleanup: () => {
      if (previousDuckDbPath === undefined) delete process.env.ENERGYIQ_DUCKDB_PATH;
      else process.env.ENERGYIQ_DUCKDB_PATH = previousDuckDbPath;
      metadata.close();
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        if (process.platform !== "win32" || !(error instanceof Error) || !("code" in error)
          || (error.code !== "EPERM" && error.code !== "EBUSY")) throw error;
      }
    },
  };
};

const schedulerConnector = (metadata: ReturnType<typeof createMetadataStore>) => {
  const project = metadata.energyIq.getProject(TUYA_OFFICE_PROJECT_ID);
  const revision = metadata.energyIq.projectSetup.listHierarchyRevisions(project.id)
    .find((candidate) => candidate.id === project.hierarchy_revision_id)!;
  const document = JSON.parse(revision.snapshot_json) as {
    meter_mapping?: { rows?: Array<{ id: string }> };
  };
  return resolveEnergyTuyaProjectConnector({
    metadataStore: metadata,
    projectId: TUYA_OFFICE_PROJECT_ID,
    env: {
      ENERGYIQ_TUYA_CONNECTOR_PROJECT_ID: TUYA_OFFICE_PROJECT_ID,
      ENERGYIQ_TUYA_CONNECTOR_WORKSPACE_ID: TUYA_OFFICE_WORKSPACE_ID,
      ENERGYIQ_TUYA_DEVICE_BINDINGS_JSON: JSON.stringify(Object.fromEntries(
        (document.meter_mapping?.rows ?? []).map((row, index) => [
          row.id,
          `exampledevice${String(index + 1).padStart(3, "0")}`,
        ]),
      )),
    },
  });
};

const schedulerArtifact = (startTime: number, endTime: number): TuyaReportLogArtifact => ({
  schemaVersion: TUYA_REPORT_LOG_ARTIFACT_VERSION,
  provider: "tuya",
  region: "sg",
  endpoint: TUYA_SINGAPORE_ENDPOINT,
  createdAt: "2026-08-21T03:00:00.000Z",
  request: {
    startTime,
    endTime,
    codes: ["cur_power", "total_forward_energy"],
    deviceCount: TUYA_OFFICE_EXAMPLE_DEVICE_BINDINGS.length,
  },
  devices: TUYA_OFFICE_EXAMPLE_DEVICE_BINDINGS.map((binding, index) => ({
    sourceLabel: binding.sourceLabel,
    properties: {
      totalForwardEnergy: { code: "total_forward_energy", scale: 2, unit: "kw.h" },
      currentPower: { code: "cur_power", scale: 3, unit: "kW" },
    },
    logs: [
      { code: "total_forward_energy" as const, eventTime: startTime, value: 10_000 + index * 100 },
      { code: "total_forward_energy" as const, eventTime: endTime, value: 10_100 + index * 100 },
    ],
  })),
});
