import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type * as DuckDbModule from "duckdb";
import type { EnergyIqSnapshotFactScope } from "@datafoundry/metadata";

import { applyDuckDbWriteLimits, duckDbWriteLimits, getDuckDbDatabase, resetDuckDbWriteLimits } from "./duckdb-database-cache.js";
import { energyCanonicalIntervalIntegritySql } from "./energy-snapshot-guard.js";

export type EnergyRawReadingWrite = {
  workspaceId: string;
  projectId: string;
  importBatchId: string;
  resource: "electricity" | "water";
  sourceLabel: string;
  meterPointId?: string;
  scopeId?: string;
  eventTime?: string;
  activeEnergyKwh?: number;
  sourceFile: string;
  sourceSha256: string;
  sourceRowNumber: number;
  isValid: boolean;
  validationError?: string;
  isOverlapConflict: boolean;
};

export type EnergyNormalizedReadingWrite = {
  workspaceId: string;
  projectId: string;
  importBatchId: string;
  resource: "electricity" | "water";
  meterPointId: string;
  scopeId: string;
  parentNodeId?: string;
  sourceLabel: string;
  category: string;
  meterRole: string;
  eventTime: string;
  activeEnergyKwh: number;
  sourceFile: string;
  sourceSha256: string;
  sourceRowNumber: number;
  sourceReadingKind: "cumulative_energy" | "cumulative_energy_event" | "interval_usage";
};

export type EnergyIntervalFactWrite = {
  workspaceId: string;
  projectId: string;
  importBatchId: string;
  resource: "electricity" | "water";
  meterPointId: string;
  scopeId: string;
  parentNodeId?: string;
  sourceLabel: string;
  category: string;
  meterRole: string;
  intervalStart: string;
  intervalEnd: string;
  elapsedMinutes: number;
  activeEnergyKwh: number;
  previousActiveEnergyKwh: number;
  rawDeltaKwh: number;
  usageKwh?: number;
  averageKw?: number;
  qualityStatus: string;
  localDate: string;
  localHour: number;
  dayType: string;
  isOperating?: boolean;
  sourceFile: string;
  sourceSha256: string;
  sourceReadingKind: "cumulative_energy" | "cumulative_energy_event" | "interval_usage";
};

export type EnergyQualityEventWrite = {
  workspaceId: string;
  projectId: string;
  importBatchId: string;
  meterPointId?: string;
  sourceLabel?: string;
  eventTime?: string;
  code: string;
  severity: "warning" | "error";
  details: unknown;
  sourceReadingKind: "cumulative_energy" | "cumulative_energy_event" | "interval_usage";
};

export type EnergyFactMaterializationBatchWrite = {
  importBatchId: string;
  sourceSha256: string;
  /** Reuse source rows already committed for this exact Batch/SHA; only canonical facts are rebuilt. */
  preserveExisting?: true;
  /**
   * With a reading retention limit, every reading in this preserved Batch is older than the limit, so the limit may
   * already have removed all its source rows. Only then may a preserved Batch hold no rows.
   */
  retentionExpired?: true;
  rawReadings: EnergyRawReadingWrite[];
  normalizedReadings: EnergyNormalizedReadingWrite[];
  intervalFacts: EnergyIntervalFactWrite[];
  qualityEvents: EnergyQualityEventWrite[];
};

type EnergyFactScopedBatchWrite = EnergyFactMaterializationBatchWrite & {
  projectId: string;
  snapshotFactScope: EnergyIqSnapshotFactScope;
};

export type EnergyFactMaterializationStats = {
  rawRows: number;
  normalizedRows: number;
  intervalFacts: number;
  qualityEvents: number;
};

export type EnergyFactProjectAudit = {
  rawRowCount: number;
  invalidRawRowCount: number;
  unmappedRawRowCount: number;
  rawOverlapConflictCount: number;
  normalizedReadingCount: number;
  intervalFactCount: number;
  duplicateNormalizedReadingCount: number;
  duplicateIntervalFactCount: number;
  invalidIntervalDurationCount: number;
  cadenceGapIntervalCount: number;
  negativeDeltaIntervalCount: number;
  legacyRawRowCount: number;
  legacyNormalizedReadingCount: number;
  legacyIntervalFactCount: number;
  legacyCanonicalRowCount: number;
  canonicalMeterSeriesCount: number;
  adjacentReadingPairCount: number;
  missingAdjacentIntervalCount: number;
  orphanIntervalFactCount: number;
};

export const ENERGY_FACT_WRITER_CONTRACT_VERSION = "energy-fact-writer-snapshot-manifest-v4" as const;
export const ENERGY_FACT_WRITER_HISTORICAL_CONTRACT_VERSIONS = [
  "energy-fact-writer-snapshot-manifest-v3",
] as const;

export type EnergyFactProjectMaterializationWrite = {
  databasePath: string;
  projectId: string;
  timezone: string;
  expectedPreviousDataSnapshotId: string;
  snapshotFactScope: EnergyIqSnapshotFactScope;
  batches: EnergyFactMaterializationBatchWrite[];
  /**
   * The client's reading retention limit as an instant (ISO 8601). Source readings, intervals and quality events
   * older than it are deleted inside this materialization's transaction, before the canonical facts and their digest
   * are rebuilt, so the published Snapshot and the guard always describe the trimmed data. Absent: nothing is deleted.
   */
  retainFrom?: string;
};

export type EnergyFactProjectMaterializationResult = {
  batchStats: Record<string, EnergyFactMaterializationStats>;
  projectAudit: EnergyFactProjectAudit;
  timings: EnergyFactProjectMaterializationTimings;
};

export type EnergyFactProjectMaterializationTimings = {
  sourceWriteByBatch: Array<{
    importBatchId: string;
    deleteExistingMs: number;
    historicalMappingMs: number;
    rawWriteMs: number;
    normalizedWriteMs: number;
    intervalWriteMs: number;
    qualityWriteMs: number;
    totalMs: number;
  }>;
  sourceWriteMs: number;
  canonicalRebuildMs: number;
  integrityAndCheckpointMs: number;
  totalMs: number;
};

export type EnergyFactProjectState = EnergyIqSnapshotFactScope & {
  factWriterContractVersion: string;
  canonicalIntervalCount: number;
  canonicalIntervalDigest: string;
};

export const resetEnergyFactProjectMaterialization = async (input: {
  databasePath: string;
  projectId: string;
  expectedDataSnapshotId: string;
}): Promise<void> => {
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  if (databasePath !== ":memory:" && !existsSync(databasePath)) return;
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  try {
    await ensureFactSchema(connection);
    await duckDbRun(connection, "BEGIN TRANSACTION");
    const state = await duckDbGet(connection, `
      SELECT data_snapshot_id FROM energy_project_fact_state WHERE project_id = ?
    `, [input.projectId]);
    if (state.data_snapshot_id !== input.expectedDataSnapshotId) {
      throw new Error(`ENERGYIQ_SNAPSHOT_STALE:${String(state.data_snapshot_id ?? "<missing>")}`);
    }
    for (const table of ["normalized_meter_readings", "energy_interval_facts", "energy_quality_events"]) {
      await duckDbRun(connection, `DELETE FROM ${table} WHERE project_id = ?`, [input.projectId]);
    }
    await duckDbRun(connection, "DELETE FROM energy_project_fact_state WHERE project_id = ?", [input.projectId]);
    await duckDbRun(connection, "COMMIT");
    await duckDbRun(connection, "CHECKPOINT");
  } catch (error) {
    await duckDbRun(connection, "ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

export const writeEnergyFactProjectMaterialization = async (
  input: EnergyFactProjectMaterializationWrite,
): Promise<EnergyFactProjectMaterializationResult> => {
  const totalStartedAt = performance.now();
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
  validateProjectMaterializationInput(input);
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  const bulkRoot = mkdtempSync(join(tmpdir(), "energy-fact-bulk-"));
  let bulkFileSequence = 0;
  // The canonical rebuild below is the API's largest use of memory: hold it to the write limits so DuckDB spills to
  // disk instead of growing past the container (duckdb-database-cache.ts), and put DuckDB's settings back after.
  const writeLimits = duckDbWriteLimits();
  try {
    await applyDuckDbWriteLimits(databasePath, connection, writeLimits);
    await ensureFactSchema(connection);
    await duckDbRun(connection, "BEGIN TRANSACTION");
    await assertExpectedPreviousFactState(connection, input);
    const sourceWriteStartedAt = performance.now();
    const sourceWriteByBatch: EnergyFactProjectMaterializationTimings["sourceWriteByBatch"] = [];
    for (const batch of input.batches) {
      const batchStartedAt = performance.now();
      const write: EnergyFactScopedBatchWrite = {
        projectId: input.projectId,
        snapshotFactScope: input.snapshotFactScope,
        ...batch,
      };
      let deleteExistingMs = 0;
      let historicalMappingMs = 0;
      let rawWriteMs = 0;
      let normalizedWriteMs = 0;
      let intervalWriteMs = 0;
      let qualityWriteMs = 0;
      if (write.preserveExisting) {
        await assertExistingBatchSourceRows(connection, write, input.retainFrom !== undefined && write.retentionExpired === true);
      } else {
        const deleteExistingStartedAt = performance.now();
        await deleteExistingBatch(connection, write);
        deleteExistingMs = elapsedMs(deleteExistingStartedAt);
        const historicalMappingStartedAt = performance.now();
        await updateHistoricalMappings(connection, write.normalizedReadings);
        historicalMappingMs = elapsedMs(historicalMappingStartedAt);
        const rawWriteStartedAt = performance.now();
        await insertRows(connection, "raw_meter_readings", RAW_COLUMNS, write.rawReadings.map(rawValues),
          join(bulkRoot, `${++bulkFileSequence}-raw.csv`));
        rawWriteMs = elapsedMs(rawWriteStartedAt);
        const normalizedWriteStartedAt = performance.now();
        await insertRows(connection, "energy_source_normalized_readings", NORMALIZED_COLUMNS, write.normalizedReadings.map(normalizedValues),
          join(bulkRoot, `${++bulkFileSequence}-normalized.csv`));
        normalizedWriteMs = elapsedMs(normalizedWriteStartedAt);
        const intervalWriteStartedAt = performance.now();
        await insertRows(connection, "energy_source_interval_facts", FACT_COLUMNS, write.intervalFacts.map(factValues),
          join(bulkRoot, `${++bulkFileSequence}-intervals.csv`));
        intervalWriteMs = elapsedMs(intervalWriteStartedAt);
        const qualityWriteStartedAt = performance.now();
        await insertRows(connection, "energy_source_quality_events", QUALITY_COLUMNS, write.qualityEvents.map((event) => qualityValues(event, write.sourceSha256)),
          join(bulkRoot, `${++bulkFileSequence}-quality.csv`));
        qualityWriteMs = elapsedMs(qualityWriteStartedAt);
      }
      sourceWriteByBatch.push({
        importBatchId: batch.importBatchId,
        deleteExistingMs,
        historicalMappingMs,
        rawWriteMs,
        normalizedWriteMs,
        intervalWriteMs,
        qualityWriteMs,
        totalMs: elapsedMs(batchStartedAt),
      });
    }
    if (input.retainFrom !== undefined) await deleteSourceRowsBefore(connection, input.projectId, input.retainFrom);
    const sourceWriteMs = elapsedMs(sourceWriteStartedAt);
    const canonicalRebuildMs = await publishCanonicalProjectFacts(
      connection,
      input.projectId,
      input.timezone,
      input.snapshotFactScope,
    );
    const integrityStartedAt = performance.now();
    const batchStats: Record<string, EnergyFactMaterializationStats> = {};
    for (const batch of input.batches) {
      batchStats[batch.importBatchId] = await readMaterializationStats(connection, batch.importBatchId);
    }
    const projectAudit = await readProjectAudit(connection, input.projectId, input.snapshotFactScope.sourceSha256);
    await duckDbRun(connection, "COMMIT");
    await duckDbRun(connection, "CHECKPOINT");
    const integrityAndCheckpointMs = elapsedMs(integrityStartedAt);
    return {
      batchStats,
      projectAudit,
      timings: {
        sourceWriteByBatch,
        sourceWriteMs,
        canonicalRebuildMs,
        integrityAndCheckpointMs,
        totalMs: elapsedMs(totalStartedAt),
      },
    };
  } catch (error) {
    await duckDbRun(connection, "ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    try {
      await resetDuckDbWriteLimits(databasePath, connection, writeLimits).catch(() => undefined);
      await duckDbClose(connection).catch(ignoreAlreadyClosed);
    } finally {
      cleanupBulkRoot(bulkRoot);
    }
  }
};

export const readEnergyFactProjectState = async (input: {
  databasePath: string;
  projectId: string;
}): Promise<EnergyFactProjectState | null> => {
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  if (databasePath !== ":memory:" && !existsSync(databasePath)) return null;
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  try {
    await assertFactReadSchema(connection);
    const row = await duckDbGet(connection, `
      SELECT workspace_id, project_id, data_snapshot_id, manifest_fingerprint,
        source_sha256_json, fact_writer_contract_version,
        canonical_interval_count, canonical_interval_digest
      FROM energy_project_fact_state
      WHERE project_id = ?
    `, [input.projectId]);
    if (typeof row.project_id !== "string") return null;
    const sourceSha256 = JSON.parse(String(row.source_sha256_json)) as unknown;
    if (!Array.isArray(sourceSha256) || !sourceSha256.every((value) => typeof value === "string")) {
      throw new Error("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE");
    }
    return {
      workspaceId: String(row.workspace_id),
      projectId: String(row.project_id),
      dataSnapshotId: String(row.data_snapshot_id),
      manifestFingerprint: String(row.manifest_fingerprint),
      sourceSha256,
      factWriterContractVersion: String(row.fact_writer_contract_version),
      canonicalIntervalCount: requiredNonNegativeInteger(row.canonical_interval_count),
      canonicalIntervalDigest: requiredSha256(row.canonical_interval_digest),
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE")) {
      throw error;
    }
    throw new Error("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE");
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

/**
 * The oldest dated source row (reading or interval) the project still holds, as an ISO instant, or null when there
 * is none. The reading retention clean-up republishes a project only when this is older than the client's limit.
 */
export const readEnergyFactProjectOldestReading = async (input: {
  databasePath: string;
  projectId: string;
}): Promise<string | null> => {
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  if (databasePath !== ":memory:" && !existsSync(databasePath)) return null;
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  try {
    await ensureFactSchema(connection);
    const row = await duckDbGet(connection, `
      SELECT CAST(epoch_ms(MIN(oldest)) AS DOUBLE) AS oldest_ms FROM (
        SELECT MIN(event_time) AS oldest FROM raw_meter_readings WHERE project_id = ?
        UNION ALL SELECT MIN(event_time) FROM energy_source_normalized_readings WHERE project_id = ?
        UNION ALL SELECT MIN(interval_start) FROM energy_source_interval_facts WHERE project_id = ?
      )
    `, [input.projectId, input.projectId, input.projectId]);
    const oldestMs = Number(row.oldest_ms);
    return row.oldest_ms === null || row.oldest_ms === undefined || !Number.isFinite(oldestMs)
      ? null
      : new Date(oldestMs).toISOString();
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

/** Materialization-only probe: legacy databases without the v3 state table are uninitialized. */
export const probeEnergyFactProjectStateForMaterialization = async (input: {
  databasePath: string;
  projectId: string;
}): Promise<EnergyFactProjectState | null> => {
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  if (databasePath !== ":memory:" && !existsSync(databasePath)) return null;
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  let hasCurrentStateSchema = false;
  try {
    const row = await duckDbGet(connection, `
      SELECT COUNT(DISTINCT column_name) AS column_count
      FROM information_schema.columns
      WHERE table_schema = 'main'
        AND table_name = 'energy_project_fact_state'
        AND column_name IN (
          'project_id',
          'workspace_id',
          'data_snapshot_id',
          'manifest_fingerprint',
          'source_sha256_json',
          'fact_writer_contract_version',
          'canonical_interval_count',
          'canonical_interval_digest'
        )
    `);
    hasCurrentStateSchema = Number(row.column_count ?? 0) === 8;
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
  if (!hasCurrentStateSchema) return null;
  return readEnergyFactProjectState({ databasePath, projectId: input.projectId });
};

export const readEnergyFactProjectAudit = async (input: {
  databasePath: string;
  projectId: string;
}): Promise<EnergyFactProjectAudit> => {
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  try {
    await assertFactReadSchema(connection);
    return await readProjectAudit(connection, input.projectId);
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

const updateHistoricalMappings = async (
  connection: DuckDbModule.Connection,
  readings: EnergyNormalizedReadingWrite[],
): Promise<void> => {
  const mappingByLabel = new Map<string, EnergyNormalizedReadingWrite>();
  for (const reading of readings) mappingByLabel.set(reading.sourceLabel, reading);
  for (const mapped of mappingByLabel.values()) {
    await duckDbRun(connection, `
      UPDATE raw_meter_readings
      SET meter_node_id = ?, scope_id = ?
      WHERE project_id = ? AND device_name = ?
    `, [mapped.meterPointId, mapped.scopeId, mapped.projectId, mapped.sourceLabel]);
    await duckDbRun(connection, `
      UPDATE energy_source_normalized_readings
      SET meter_node_id = ?, scope_id = ?, level_node_id = ?, category = ?, meter_role = ?
      WHERE project_id = ? AND device_name = ?
    `, [
      mapped.meterPointId,
      mapped.scopeId,
      mapped.parentNodeId ?? null,
      mapped.category,
      mapped.meterRole,
      mapped.projectId,
      mapped.sourceLabel,
    ]);
    await duckDbRun(connection, `
      UPDATE energy_source_interval_facts
      SET meter_node_id = ?, scope_id = ?, parent_node_id = ?, level_node_id = ?,
          appliance = ?, circuit_name = device_name, category = ?, meter_role = ?
      WHERE project_id = ? AND device_name = ?
    `, [
      mapped.meterPointId,
      mapped.scopeId,
      mapped.parentNodeId ?? null,
      mapped.parentNodeId ?? null,
      mapped.category,
      mapped.category,
      mapped.meterRole,
      mapped.projectId,
      mapped.sourceLabel,
    ]);
  }
};

export const readEnergyFactMaterializationStats = async (input: {
  databasePath: string;
  importBatchId: string;
}): Promise<EnergyFactMaterializationStats> => {
  const databasePath = input.databasePath === ":memory:" ? input.databasePath : resolve(input.databasePath);
  const database = await getDuckDbDatabase(databasePath);
  const connection = database.connect();
  try {
    return await readMaterializationStats(connection, input.importBatchId);
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

const readMaterializationStats = async (
  connection: DuckDbModule.Connection,
  importBatchId: string,
): Promise<EnergyFactMaterializationStats> => {
  const row = await duckDbGet(connection, `
    SELECT
      (SELECT COUNT(*) FROM raw_meter_readings WHERE import_batch_id = ?) AS raw_rows,
      (SELECT COUNT(*) FROM normalized_meter_readings WHERE import_batch_id = ?) AS normalized_rows,
      (SELECT COUNT(*) FROM energy_interval_facts WHERE import_batch_id = ?) AS interval_facts,
      (SELECT COUNT(*) FROM energy_quality_events WHERE import_batch_id = ?) AS quality_events
  `, [importBatchId, importBatchId, importBatchId, importBatchId]);
  return {
    rawRows: Number(row.raw_rows ?? 0),
    normalizedRows: Number(row.normalized_rows ?? 0),
    intervalFacts: Number(row.interval_facts ?? 0),
    qualityEvents: Number(row.quality_events ?? 0),
  };
};

const readProjectAudit = async (
  connection: DuckDbModule.Connection,
  projectId: string,
  sourceSha256?: readonly string[],
): Promise<EnergyFactProjectAudit> => {
  const normalizedSources = sourceSha256?.map((value) => value.toLocaleLowerCase());
  const rawManifestClause = normalizedSources && normalizedSources.length > 0
    ? ` AND lower(source_sha256) IN (${normalizedSources.map(() => "?").join(", ")})`
    : "";
  const rawParameters = (): string[] => [projectId, ...(normalizedSources ?? [])];
  const row = await duckDbGet(connection, `
    SELECT
      (SELECT COUNT(*) FROM raw_meter_readings WHERE project_id = ?${rawManifestClause}) AS raw_rows,
      (SELECT COUNT(*) FROM raw_meter_readings WHERE project_id = ?${rawManifestClause} AND is_valid IS NOT TRUE) AS invalid_raw_rows,
      (SELECT COUNT(*) FROM raw_meter_readings WHERE project_id = ?${rawManifestClause} AND is_valid AND meter_node_id IS NULL) AS unmapped_raw_rows,
      (SELECT COUNT(*) FROM raw_meter_readings WHERE project_id = ?${rawManifestClause} AND is_overlap_conflict) AS raw_overlap_conflicts,
      (SELECT COUNT(*) FROM normalized_meter_readings WHERE project_id = ?) AS normalized_rows,
      (SELECT COUNT(*) FROM energy_interval_facts WHERE project_id = ?) AS interval_facts,
      (SELECT COALESCE(SUM(row_count - 1), 0) FROM (
        SELECT COUNT(*) AS row_count
        FROM normalized_meter_readings
        WHERE project_id = ?
        GROUP BY meter_node_id, event_time
        HAVING COUNT(*) > 1
      )) AS duplicate_normalized_rows,
      (SELECT COALESCE(SUM(row_count - 1), 0) FROM (
        SELECT COUNT(*) AS row_count
        FROM energy_interval_facts
        WHERE project_id = ?
        GROUP BY meter_node_id, interval_start
        HAVING COUNT(*) > 1
      )) AS duplicate_interval_facts,
      (SELECT COUNT(*) FROM (
        SELECT elapsed_minutes, quality_status, median(elapsed_minutes) OVER (
          PARTITION BY resource, meter_node_id
        ) AS typical_elapsed_minutes
        FROM energy_interval_facts
        WHERE project_id = ?
      ) durations
        WHERE elapsed_minutes <= 0
          OR quality_status = 'irregular_interval'
      ) AS invalid_interval_durations,
      (SELECT COUNT(*) FROM energy_interval_facts
        WHERE project_id = ? AND quality_status = 'gap') AS cadence_gap_intervals,
      (SELECT COUNT(*) FROM energy_interval_facts
        WHERE project_id = ? AND quality_status = 'negative_delta') AS negative_delta_intervals,
      (SELECT COUNT(*) FROM raw_meter_readings
        WHERE project_id = ?${rawManifestClause} AND (
          import_batch_id IS NULL OR import_batch_id = '' OR import_batch_id = '<legacy>'
          OR source_sha256 IS NULL OR source_sha256 = '' OR source_sha256 = '<legacy>'
          OR source_file IS NULL OR source_file = '' OR source_file = '<legacy>'
          OR LOWER(source_file) LIKE '%synthetic%'
        )) AS legacy_raw_rows,
      (SELECT COUNT(*) FROM normalized_meter_readings
        WHERE project_id = ? AND (
          import_batch_id IS NULL OR import_batch_id = '' OR import_batch_id = '<legacy>'
          OR source_sha256 IS NULL OR source_sha256 = '' OR source_sha256 = '<legacy>'
          OR source_file IS NULL OR source_file = '' OR source_file = '<legacy>'
          OR LOWER(source_file) LIKE '%synthetic%'
        )) AS legacy_normalized_rows,
      (SELECT COUNT(*) FROM energy_interval_facts
        WHERE project_id = ? AND (
          import_batch_id IS NULL OR import_batch_id = '' OR import_batch_id = '<legacy>'
          OR source_sha256 IS NULL OR source_sha256 = '' OR source_sha256 = '<legacy>'
          OR source_file IS NULL OR source_file = '' OR source_file = '<legacy>'
          OR LOWER(source_file) LIKE '%synthetic%'
        )) AS legacy_interval_facts
  `, [
    ...rawParameters(),
    ...rawParameters(),
    ...rawParameters(),
    ...rawParameters(),
    ...Array.from({ length: 7 }, () => projectId),
    ...rawParameters(),
    projectId,
    projectId,
  ]);
  const completeness = await duckDbGet(connection, `
    WITH ordered_readings AS (
      SELECT
        project_id, resource, meter_node_id, event_time AS interval_end,
        LAG(event_time) OVER (
          PARTITION BY project_id, resource, meter_node_id
          ORDER BY event_time
        ) AS interval_start
      FROM normalized_meter_readings
      WHERE project_id = ? AND source_reading_kind = 'cumulative_energy'
    ), adjacent_pairs AS (
      SELECT project_id, resource, meter_node_id, interval_start, interval_end
      FROM ordered_readings
      WHERE interval_start IS NOT NULL
    )
    SELECT
      (SELECT COUNT(*) FROM (
        SELECT resource, meter_node_id
        FROM normalized_meter_readings
        WHERE project_id = ? AND source_reading_kind = 'cumulative_energy'
        GROUP BY resource, meter_node_id
      )) AS canonical_meter_series,
      (SELECT COUNT(*) FROM adjacent_pairs) AS adjacent_reading_pairs,
      (SELECT COUNT(*) FROM adjacent_pairs pair
        WHERE NOT EXISTS (
          SELECT 1 FROM energy_interval_facts fact
          WHERE fact.project_id = pair.project_id
            AND fact.resource = pair.resource
            AND fact.meter_node_id = pair.meter_node_id
            AND fact.source_reading_kind = 'cumulative_energy'
            AND fact.interval_start = pair.interval_start
            AND fact.interval_end = pair.interval_end
        )) AS missing_adjacent_intervals,
      (SELECT COUNT(*) FROM energy_interval_facts fact
        WHERE fact.project_id = ?
          AND fact.source_reading_kind = 'cumulative_energy'
          AND NOT EXISTS (
            SELECT 1 FROM adjacent_pairs pair
            WHERE pair.project_id = fact.project_id
              AND pair.resource = fact.resource
              AND pair.meter_node_id = fact.meter_node_id
              AND pair.interval_start = fact.interval_start
              AND pair.interval_end = fact.interval_end
          )) AS orphan_interval_facts
  `, [projectId, projectId, projectId]);
  const legacyNormalizedReadingCount = Number(row.legacy_normalized_rows ?? 0);
  const legacyIntervalFactCount = Number(row.legacy_interval_facts ?? 0);
  return {
    rawRowCount: Number(row.raw_rows ?? 0),
    invalidRawRowCount: Number(row.invalid_raw_rows ?? 0),
    unmappedRawRowCount: Number(row.unmapped_raw_rows ?? 0),
    rawOverlapConflictCount: Number(row.raw_overlap_conflicts ?? 0),
    normalizedReadingCount: Number(row.normalized_rows ?? 0),
    intervalFactCount: Number(row.interval_facts ?? 0),
    duplicateNormalizedReadingCount: Number(row.duplicate_normalized_rows ?? 0),
    duplicateIntervalFactCount: Number(row.duplicate_interval_facts ?? 0),
    invalidIntervalDurationCount: Number(row.invalid_interval_durations ?? 0),
    cadenceGapIntervalCount: Number(row.cadence_gap_intervals ?? 0),
    negativeDeltaIntervalCount: Number(row.negative_delta_intervals ?? 0),
    legacyRawRowCount: Number(row.legacy_raw_rows ?? 0),
    legacyNormalizedReadingCount,
    legacyIntervalFactCount,
    legacyCanonicalRowCount: legacyNormalizedReadingCount + legacyIntervalFactCount,
    canonicalMeterSeriesCount: Number(completeness.canonical_meter_series ?? 0),
    adjacentReadingPairCount: Number(completeness.adjacent_reading_pairs ?? 0),
    missingAdjacentIntervalCount: Number(completeness.missing_adjacent_intervals ?? 0),
    orphanIntervalFactCount: Number(completeness.orphan_interval_facts ?? 0),
  };
};

/** Every fact table that stores project rows stamped with their owning workspace. */
const ENERGY_FACT_PROJECT_TABLES = [
  "raw_meter_readings",
  "normalized_meter_readings",
  "energy_source_normalized_readings",
  "energy_interval_facts",
  "energy_quality_events",
  "energy_source_quality_events",
  "energy_source_interval_facts",
  "energy_project_fact_state",
] as const;

export type EnergyFactProjectRowCounts = Record<(typeof ENERGY_FACT_PROJECT_TABLES)[number], number>;

/**
 * Copies one project's facts into another workspace's store, restamped with the target workspace.
 * The source store is left untouched; callers purge it only after the metadata move commits.
 */
export const copyEnergyFactProjectToWorkspace = async (input: {
  sourceDatabasePath: string;
  targetDatabasePath: string;
  projectId: string;
  targetWorkspaceId: string;
}): Promise<EnergyFactProjectRowCounts> => {
  const sourcePath = resolve(input.sourceDatabasePath);
  const targetPath = resolve(input.targetDatabasePath);
  if (sourcePath === targetPath) throw new Error("ENERGYIQ_FACT_STORE_MOVE_SAME_PATH");
  const counts = Object.fromEntries(ENERGY_FACT_PROJECT_TABLES.map((table) => [table, 0])) as EnergyFactProjectRowCounts;
  if (!existsSync(sourcePath)) return counts;
  const stagingDirectory = mkdtempSync(join(tmpdir(), "energyiq-project-move-"));
  const source = (await getDuckDbDatabase(sourcePath)).connect();
  let sourceWorkspaceId: string | null = null;
  try {
    await ensureFactSchema(source);
    const state = await duckDbGet(source, "SELECT workspace_id FROM energy_project_fact_state WHERE project_id = ?", [input.projectId]);
    sourceWorkspaceId = typeof state.workspace_id === "string" ? state.workspace_id : null;
    for (const table of ENERGY_FACT_PROJECT_TABLES) {
      const row = await duckDbGet(source, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, [input.projectId]);
      counts[table] = Number(row.n ?? 0);
      if (counts[table] === 0) continue;
      const stagingFile = join(stagingDirectory, `${table}.parquet`).replaceAll("'", "''");
      await duckDbRun(
        source,
        `COPY (SELECT * REPLACE (CAST(? AS VARCHAR) AS workspace_id) FROM ${table} WHERE project_id = ?) TO '${stagingFile}' (FORMAT PARQUET)`,
        [input.targetWorkspaceId, input.projectId],
      );
    }
  } finally {
    await duckDbClose(source).catch(ignoreAlreadyClosed);
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  const target = (await getDuckDbDatabase(targetPath)).connect();
  try {
    await ensureFactSchema(target);
    await duckDbRun(target, "BEGIN TRANSACTION");
    for (const table of ENERGY_FACT_PROJECT_TABLES) {
      await duckDbRun(target, `DELETE FROM ${table} WHERE project_id = ?`, [input.projectId]);
      if (counts[table] === 0) continue;
      const stagingFile = join(stagingDirectory, `${table}.parquet`).replaceAll("'", "''");
      await duckDbRun(target, `INSERT INTO ${table} BY NAME SELECT * FROM read_parquet('${stagingFile}')`);
      const copied = await duckDbGet(target, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ? AND workspace_id = ?`, [input.projectId, input.targetWorkspaceId]);
      if (Number(copied.n ?? 0) !== counts[table]) throw new Error(`ENERGYIQ_FACT_STORE_MOVE_COUNT_MISMATCH:${table}`);
    }
    if (sourceWorkspaceId) await restampWorkspaceDigest(target, input.projectId, [sourceWorkspaceId]);
    await duckDbRun(target, "COMMIT");
    await duckDbRun(target, "CHECKPOINT");
  } catch (error) {
    await duckDbRun(target, "ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await duckDbClose(target).catch(ignoreAlreadyClosed);
    rmSync(stagingDirectory, { recursive: true, force: true });
  }
  return counts;
};

/**
 * The interval digest hashes each fact row's Workspace, so relabelling a moved project's facts leaves a digest the
 * snapshot guard rejects. Re-records it only when the rows, hashed under one of their previous Workspace labels,
 * still match the recorded digest exactly: the label is all that changed. Returns whether the digest was replaced;
 * a digest that already matches, or rows that differ in any other way, are left as they are.
 */
const restampWorkspaceDigest = async (
  connection: DuckDbModule.Connection,
  projectId: string,
  previousWorkspaceIds: readonly string[],
): Promise<boolean> => {
  const state = await duckDbGet(connection, `
    SELECT workspace_id, source_sha256_json, canonical_interval_count, canonical_interval_digest
    FROM energy_project_fact_state WHERE project_id = ?
  `, [projectId]);
  if (typeof state.workspace_id !== "string" || typeof state.canonical_interval_digest !== "string") return false;
  const sourceSha256 = JSON.parse(String(state.source_sha256_json)) as string[];
  const scope = { workspaceId: state.workspace_id, projectId, sourceSha256 };
  const recorded = { count: Number(state.canonical_interval_count), digest: state.canonical_interval_digest };
  const matches = (row: Record<string, unknown>) =>
    Number(row.canonical_interval_count) === recorded.count && row.canonical_interval_digest === recorded.digest;
  const current = await duckDbGet(connection, energyCanonicalIntervalIntegritySql(scope));
  if (matches(current)) return false;
  for (const previous of previousWorkspaceIds) {
    if (previous === state.workspace_id) continue;
    if (!matches(await duckDbGet(connection, energyCanonicalIntervalIntegritySql(scope, { digestWorkspaceId: previous })))) continue;
    await duckDbRun(connection, `
      UPDATE energy_project_fact_state SET canonical_interval_count = ?, canonical_interval_digest = ? WHERE project_id = ?
    `, [Number(current.canonical_interval_count), String(current.canonical_interval_digest), projectId]);
    return true;
  }
  return false;
};

/**
 * Repairs a project moved before moves re-recorded the interval digest: its facts carry the new Workspace label but
 * the digest of the old one, so every read is refused. See {@link restampWorkspaceDigest} for what is checked.
 */
export const repairMovedEnergyFactProjectDigest = async (input: {
  databasePath: string;
  projectId: string;
  previousWorkspaceIds: readonly string[];
}): Promise<boolean> => {
  const databasePath = resolve(input.databasePath);
  if (!existsSync(databasePath)) return false;
  const connection = (await getDuckDbDatabase(databasePath)).connect();
  try {
    await ensureFactSchema(connection);
    await duckDbRun(connection, "BEGIN TRANSACTION");
    const repaired = await restampWorkspaceDigest(connection, input.projectId, input.previousWorkspaceIds);
    await duckDbRun(connection, "COMMIT");
    if (repaired) await duckDbRun(connection, "CHECKPOINT");
    return repaired;
  } catch (error) {
    await duckDbRun(connection, "ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

/** Removes one project's facts from a workspace store, e.g. the old store after a move or a rolled-back copy. */
export const purgeEnergyFactProject = async (input: {
  databasePath: string;
  projectId: string;
}): Promise<void> => {
  const databasePath = resolve(input.databasePath);
  if (!existsSync(databasePath)) return;
  const connection = (await getDuckDbDatabase(databasePath)).connect();
  try {
    await ensureFactSchema(connection);
    await duckDbRun(connection, "BEGIN TRANSACTION");
    for (const table of ENERGY_FACT_PROJECT_TABLES) {
      await duckDbRun(connection, `DELETE FROM ${table} WHERE project_id = ?`, [input.projectId]);
    }
    await duckDbRun(connection, "COMMIT");
    await duckDbRun(connection, "CHECKPOINT");
  } catch (error) {
    await duckDbRun(connection, "ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await duckDbClose(connection).catch(ignoreAlreadyClosed);
  }
};

const ensureFactSchema = async (connection: DuckDbModule.Connection): Promise<void> => {
  await duckDbRun(connection, `
    CREATE TABLE IF NOT EXISTS raw_meter_readings (
      workspace_id VARCHAR, project_id VARCHAR, resource VARCHAR, device_name VARCHAR,
      event_time TIMESTAMPTZ, active_energy_kwh DOUBLE, source_file VARCHAR,
      source_sha256 VARCHAR, source_row_number INTEGER, is_valid BOOLEAN,
      validation_error VARCHAR, is_overlap_conflict BOOLEAN
    );
    CREATE TABLE IF NOT EXISTS normalized_meter_readings (
      workspace_id VARCHAR, project_id VARCHAR, resource VARCHAR, meter_node_id VARCHAR,
      level_node_id VARCHAR, device_name VARCHAR, category VARCHAR, meter_role VARCHAR,
      event_time TIMESTAMPTZ, active_energy_kwh DOUBLE, source_file VARCHAR,
      source_sha256 VARCHAR, source_row_number INTEGER
    );
    CREATE TABLE IF NOT EXISTS energy_source_normalized_readings (
      workspace_id VARCHAR, project_id VARCHAR, import_batch_id VARCHAR, resource VARCHAR,
      meter_node_id VARCHAR, scope_id VARCHAR, level_node_id VARCHAR, device_name VARCHAR,
      category VARCHAR, meter_role VARCHAR, event_time TIMESTAMPTZ, active_energy_kwh DOUBLE,
      source_file VARCHAR, source_sha256 VARCHAR, source_row_number INTEGER,
      source_reading_kind VARCHAR
    );
    CREATE TABLE IF NOT EXISTS energy_interval_facts (
      workspace_id VARCHAR, project_id VARCHAR, resource VARCHAR, meter_node_id VARCHAR,
      parent_node_id VARCHAR, level_node_id VARCHAR, device_name VARCHAR, appliance VARCHAR,
      circuit_name VARCHAR, category VARCHAR, meter_role VARCHAR, source_reading_kind VARCHAR,
      interval_start TIMESTAMPTZ, interval_end TIMESTAMPTZ, elapsed_minutes DOUBLE,
      active_energy_kwh DOUBLE, previous_active_energy_kwh DOUBLE, raw_delta_kwh DOUBLE,
      usage_kwh DOUBLE, average_kw DOUBLE, quality_status VARCHAR, local_date DATE,
      local_hour INTEGER, day_type VARCHAR, is_operating BOOLEAN, source_file VARCHAR,
      source_sha256 VARCHAR
    );
    CREATE TABLE IF NOT EXISTS energy_quality_events (
      workspace_id VARCHAR NOT NULL,
      project_id VARCHAR NOT NULL,
      import_batch_id VARCHAR NOT NULL,
      meter_node_id VARCHAR,
      source_label VARCHAR,
      event_time TIMESTAMPTZ,
      code VARCHAR NOT NULL,
      severity VARCHAR NOT NULL,
      details_json JSON NOT NULL,
      source_reading_kind VARCHAR,
      source_sha256 VARCHAR
    );
    CREATE TABLE IF NOT EXISTS energy_source_quality_events (
      workspace_id VARCHAR NOT NULL, project_id VARCHAR NOT NULL,
      import_batch_id VARCHAR NOT NULL, meter_node_id VARCHAR, source_label VARCHAR,
      event_time TIMESTAMPTZ, code VARCHAR NOT NULL, severity VARCHAR NOT NULL,
      details_json JSON NOT NULL, source_reading_kind VARCHAR, source_sha256 VARCHAR
    );
    CREATE TABLE IF NOT EXISTS energy_source_interval_facts (
      workspace_id VARCHAR, project_id VARCHAR, import_batch_id VARCHAR, resource VARCHAR,
      meter_node_id VARCHAR, scope_id VARCHAR, parent_node_id VARCHAR, level_node_id VARCHAR,
      device_name VARCHAR, appliance VARCHAR, circuit_name VARCHAR, category VARCHAR,
      meter_role VARCHAR, source_reading_kind VARCHAR, interval_start TIMESTAMPTZ,
      interval_end TIMESTAMPTZ, elapsed_minutes DOUBLE, active_energy_kwh DOUBLE,
      previous_active_energy_kwh DOUBLE, raw_delta_kwh DOUBLE, usage_kwh DOUBLE,
      average_kw DOUBLE, quality_status VARCHAR, local_date DATE, local_hour INTEGER,
      day_type VARCHAR, is_operating BOOLEAN, source_file VARCHAR, source_sha256 VARCHAR
    );
    CREATE TABLE IF NOT EXISTS energy_project_fact_state (
      project_id VARCHAR PRIMARY KEY,
      workspace_id VARCHAR NOT NULL,
      data_snapshot_id VARCHAR NOT NULL,
      manifest_fingerprint VARCHAR NOT NULL,
      source_sha256_json JSON NOT NULL,
      fact_writer_contract_version VARCHAR NOT NULL,
      canonical_interval_count UBIGINT,
      canonical_interval_digest VARCHAR,
      updated_at TIMESTAMPTZ NOT NULL
    );
  `);
  await duckDbRun(connection, `
    ALTER TABLE raw_meter_readings ADD COLUMN IF NOT EXISTS import_batch_id VARCHAR;
    ALTER TABLE raw_meter_readings ADD COLUMN IF NOT EXISTS meter_node_id VARCHAR;
    ALTER TABLE raw_meter_readings ADD COLUMN IF NOT EXISTS scope_id VARCHAR;
    ALTER TABLE normalized_meter_readings ADD COLUMN IF NOT EXISTS import_batch_id VARCHAR;
    ALTER TABLE normalized_meter_readings ADD COLUMN IF NOT EXISTS scope_id VARCHAR;
    ALTER TABLE normalized_meter_readings ADD COLUMN IF NOT EXISTS source_reading_kind VARCHAR;
    ALTER TABLE energy_interval_facts ADD COLUMN IF NOT EXISTS import_batch_id VARCHAR;
    ALTER TABLE energy_interval_facts ADD COLUMN IF NOT EXISTS scope_id VARCHAR;
    ALTER TABLE energy_interval_facts ADD COLUMN IF NOT EXISTS source_reading_kind VARCHAR;
    ALTER TABLE energy_quality_events ADD COLUMN IF NOT EXISTS source_reading_kind VARCHAR;
    ALTER TABLE energy_quality_events ADD COLUMN IF NOT EXISTS source_sha256 VARCHAR;
    ALTER TABLE energy_project_fact_state ADD COLUMN IF NOT EXISTS canonical_interval_count UBIGINT;
    ALTER TABLE energy_project_fact_state ADD COLUMN IF NOT EXISTS canonical_interval_digest VARCHAR;
  `);
  await duckDbRun(connection, `
    UPDATE normalized_meter_readings SET scope_id = meter_node_id WHERE scope_id IS NULL;
    UPDATE normalized_meter_readings
    SET source_reading_kind = 'cumulative_energy'
    WHERE source_reading_kind IS NULL OR source_reading_kind = '';
    UPDATE energy_interval_facts SET scope_id = meter_node_id WHERE scope_id IS NULL;
    UPDATE energy_interval_facts
    SET source_reading_kind = 'cumulative_energy'
    WHERE source_reading_kind IS NULL OR source_reading_kind = '';
    UPDATE energy_quality_events
    SET source_reading_kind = 'cumulative_energy'
    WHERE source_reading_kind IS NULL OR source_reading_kind = '';
    CREATE OR REPLACE VIEW energy_daily_facts AS
    SELECT
      workspace_id, project_id, resource, meter_node_id, scope_id,
      parent_node_id, level_node_id, device_name, appliance, circuit_name,
      category, meter_role, local_date,
      SUM(usage_kwh) FILTER (WHERE quality_status IN ('ok', 'gap')) AS usage_kwh,
      MAX(average_kw) FILTER (WHERE quality_status = 'ok') AS peak_average_kw,
      COUNT(*) FILTER (WHERE quality_status = 'ok') AS valid_interval_count,
      COUNT(*) FILTER (WHERE quality_status <> 'ok') AS quality_event_count
    FROM energy_interval_facts
    GROUP BY ALL;
  `);
};

const assertFactReadSchema = async (connection: DuckDbModule.Connection): Promise<void> => {
  const row = await duckDbGet(connection, `
    SELECT COUNT(DISTINCT table_name) AS table_count
    FROM information_schema.tables
    WHERE table_schema = 'main'
      AND table_type = 'BASE TABLE'
      AND table_name IN (
        'energy_project_fact_state',
        'normalized_meter_readings',
        'energy_interval_facts',
        'energy_quality_events'
      )
  `);
  if (Number(row.table_count ?? 0) !== 4) {
    throw new Error("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE");
  }
};

const validateSnapshotFactScope = (input: EnergyFactScopedBatchWrite): void => {
  const scope = input.snapshotFactScope!;
  const rows = [
    ...input.rawReadings,
    ...input.normalizedReadings,
    ...input.intervalFacts,
    ...input.qualityEvents,
  ];
  const sourcedRows = [
    ...input.rawReadings,
    ...input.normalizedReadings,
    ...input.intervalFacts,
  ];
  if (scope.projectId !== input.projectId || rows.some((row) =>
    row.workspaceId !== scope.workspaceId
    || row.projectId !== input.projectId
    || row.importBatchId !== input.importBatchId)
    || sourcedRows.some((row) =>
      row.sourceSha256.toLocaleLowerCase() !== input.sourceSha256.toLocaleLowerCase())) {
    throw new Error("ENERGYIQ_SNAPSHOT_FACT_SCOPE_MISMATCH");
  }
  const manifestSources = new Set(scope.sourceSha256.map((value) => value.toLocaleLowerCase()));
  if (manifestSources.size === 0 || [...manifestSources].some((value) => value.trim().length === 0)) {
    throw new Error("ENERGYIQ_SNAPSHOT_FACT_SCOPE_EMPTY");
  }
  if (!manifestSources.has(input.sourceSha256.toLocaleLowerCase())) {
    throw new Error(`ENERGYIQ_IMPORT_BATCH_NOT_PINNED:${input.importBatchId}`);
  }
  if (input.preserveExisting && rows.length > 0) {
    throw new Error(`ENERGYIQ_IMPORT_BATCH_PRESERVE_INVALID:${input.importBatchId}`);
  }
};

/** Source tables and the column that dates each row; the canonical tables are rebuilt from these. */
const RETENTION_SOURCE_TABLES = [
  ["raw_meter_readings", "event_time"],
  ["energy_source_normalized_readings", "event_time"],
  ["energy_source_interval_facts", "interval_start"],
  ["energy_source_quality_events", "event_time"],
] as const;

/** Deletes the project's source rows dated before `retainFrom`. Rows without a date (some quality events) stay. */
const deleteSourceRowsBefore = async (
  connection: DuckDbModule.Connection,
  projectId: string,
  retainFrom: string,
): Promise<void> => {
  for (const [table, column] of RETENTION_SOURCE_TABLES) {
    await duckDbRun(
      connection,
      `DELETE FROM ${table} WHERE project_id = ? AND ${column} IS NOT NULL AND ${column} < CAST(? AS TIMESTAMPTZ)`,
      [projectId, retainFrom],
    );
  }
};

const assertExistingBatchSourceRows = async (
  connection: DuckDbModule.Connection,
  input: EnergyFactScopedBatchWrite,
  mayBeEmptiedByRetention = false,
): Promise<void> => {
  const row = await duckDbGet(connection, `
    SELECT (
      (SELECT COUNT(*) FROM raw_meter_readings WHERE project_id = ? AND import_batch_id = ? AND LOWER(source_sha256) = LOWER(?))
      + (SELECT COUNT(*) FROM energy_source_normalized_readings WHERE project_id = ? AND import_batch_id = ? AND LOWER(source_sha256) = LOWER(?))
      + (SELECT COUNT(*) FROM energy_source_interval_facts WHERE project_id = ? AND import_batch_id = ? AND LOWER(source_sha256) = LOWER(?))
      + (SELECT COUNT(*) FROM energy_source_quality_events WHERE project_id = ? AND import_batch_id = ? AND LOWER(source_sha256) = LOWER(?))
    ) AS row_count
  `, [
    input.projectId, input.importBatchId, input.sourceSha256,
    input.projectId, input.importBatchId, input.sourceSha256,
    input.projectId, input.importBatchId, input.sourceSha256,
    input.projectId, input.importBatchId, input.sourceSha256,
  ]);
  if (Number(row.row_count ?? 0) <= 0 && !mayBeEmptiedByRetention) {
    throw new Error(`ENERGYIQ_IMPORT_BATCH_SOURCE_ROWS_UNAVAILABLE:${input.importBatchId}`);
  }
};

const validateProjectMaterializationInput = (input: EnergyFactProjectMaterializationWrite): void => {
  if (input.retainFrom !== undefined
    && (typeof input.retainFrom !== "string" || !Number.isFinite(Date.parse(input.retainFrom)))) {
    throw new Error("ENERGYIQ_READING_RETENTION_INVALID");
  }
  const snapshotSources = input.snapshotFactScope.sourceSha256.map((value) => value.toLocaleLowerCase());
  const batchSources = input.batches.map((batch) => batch.sourceSha256.toLocaleLowerCase());
  const expectedSources = [...new Set(snapshotSources)]
    .sort((left, right) => left.localeCompare(right));
  const providedSources = [...new Set(batchSources)]
    .sort((left, right) => left.localeCompare(right));
  if (input.snapshotFactScope.projectId !== input.projectId
    || snapshotSources.length === 0
    || expectedSources.length !== snapshotSources.length
    || providedSources.length !== batchSources.length
    || expectedSources.length !== input.batches.length
    || JSON.stringify(providedSources) !== JSON.stringify(expectedSources)) {
    throw new Error("ENERGYIQ_SNAPSHOT_MANIFEST_MATERIALIZATION_INCOMPLETE");
  }
  for (const batch of input.batches) {
    validateSnapshotFactScope({
      projectId: input.projectId,
      snapshotFactScope: input.snapshotFactScope,
      ...batch,
    });
  }
};

/**
 * Most Projects are rebuilt in one group. A larger one is rebuilt a few meters at a time: every rebuild step works
 * on one meter's rows at a time, so a group gives exactly the rows the whole Project would, while DuckDB only holds
 * that group's rows. Counted across the Source and canonical tables.
 */
export const CANONICAL_GROUP_ROW_BUDGET = 200_000;

/** ENERGYIQ_CANONICAL_GROUP_ROW_BUDGET overrides the group size (a positive whole number of rows). */
export const canonicalGroupRowBudget = (env: NodeJS.ProcessEnv = process.env): number => {
  const value = Number(env.ENERGYIQ_CANONICAL_GROUP_ROW_BUDGET);
  return Number.isSafeInteger(value) && value > 0 ? value : CANONICAL_GROUP_ROW_BUDGET;
};

type CanonicalMeterGroup = { meterNodeIds: string[] } | { nullMeter: true };

/** SQL fragments for one group: every value is an escaped literal, so the long statements need no parameters. */
type CanonicalGroupScope = {
  project: string;
  sources: string;
  timezone: string;
  meters: (column: string) => string;
};

/**
 * Rebuilds the Project's canonical facts from its manifest sources: the same rows as rebuilding the whole history in
 * one go, but computed a group of meters at a time, each step in a single statement, and only rows that changed are
 * written. A nightly update so touches its recent days instead of deleting and re-inserting the whole history, and
 * builds no temporary tables. The heavy statements run through duckDbExec, which frees their working memory as soon
 * as they finish (see there).
 */
const publishCanonicalProjectFacts = async (
  connection: DuckDbModule.Connection,
  projectId: string,
  timezone: string,
  snapshotFactScope: EnergyIqSnapshotFactScope,
): Promise<number> => {
  const canonicalRebuildStartedAt = performance.now();
  const sources = snapshotFactScope.sourceSha256.map((value) => value.toLocaleLowerCase());
  // Each change is worked out twice (rows to delete, then rows to add), so both must come out bit for bit the same:
  // one thread keeps sums in the same order.
  const restoreThreads = await useSingleDuckDbThread(connection);
  try {
    const groups = await readCanonicalMeterGroups(connection, projectId);
    const scopes = groups.map((group) => canonicalGroupScope(projectId, sources, timezone, group));
    // Readings first, for every group: an Import Batch counts as a Tuya event batch when any of its readings won,
    // whichever meter it belongs to, and the intervals below need that.
    for (const scope of scopes) {
      await markRawOverlapConflicts(connection, scope);
      await assertNoAmbiguousOverlapConflicts(connection, scope);
      await applyCanonicalGroupRows(connection, {
        table: "normalized_meter_readings",
        columns: NORMALIZED_COLUMNS,
        ctes: canonicalNormalizedCtes(scope),
        desired: "desired_normalized",
        scope,
      });
    }
    const eventBatchIds = await readCanonicalEventBatchIds(connection, projectId);
    for (const scope of scopes) {
      await applyCanonicalGroupRows(connection, {
        table: "energy_interval_facts",
        columns: FACT_COLUMNS,
        ctes: canonicalIntervalCtes(scope, eventBatchIds),
        desired: "desired_intervals",
        scope,
      });
      // After the intervals: the Tuya resampling summary counts this group's canonical intervals.
      await applyCanonicalGroupRows(connection, {
        table: "energy_quality_events",
        columns: QUALITY_COLUMNS,
        ctes: canonicalQualityCtes(scope),
        desired: "desired_quality",
        scope,
      });
    }
  } finally {
    await restoreThreads();
  }
  await writeProjectFactState(connection, snapshotFactScope);
  return elapsedMs(canonicalRebuildStartedAt);
};

const useSingleDuckDbThread = async (connection: DuckDbModule.Connection): Promise<() => Promise<void>> => {
  const row = await duckDbGet(connection, "SELECT current_setting('threads') AS threads");
  const threads = Number(row.threads);
  if (threads === 1) return async () => undefined;
  await duckDbRun(connection, "SET threads = 1");
  return async () => {
    await duckDbRun(connection, Number.isSafeInteger(threads) && threads > 0 ? `SET threads = ${threads}` : "RESET threads");
  };
};

/**
 * Every meter with a Source or canonical row in this Project, packed into groups of about the row budget. A meter
 * whose rows have all gone is still listed, so its old canonical rows are removed. Rows without a meter (unmapped
 * labels, some quality events) form their own group.
 */
const readCanonicalMeterGroups = async (
  connection: DuckDbModule.Connection,
  projectId: string,
): Promise<CanonicalMeterGroup[]> => {
  const tables = [
    "raw_meter_readings",
    "energy_source_normalized_readings",
    "energy_source_interval_facts",
    "energy_source_quality_events",
    "normalized_meter_readings",
    "energy_interval_facts",
    "energy_quality_events",
  ];
  const rows = await duckDbAll(connection, `
    SELECT meter_node_id, SUM(row_count) AS row_count
    FROM (
      ${tables.map((table) => `SELECT meter_node_id, COUNT(*) AS row_count FROM ${table} WHERE project_id = ? GROUP BY meter_node_id`).join("\n      UNION ALL\n      ")}
    )
    GROUP BY meter_node_id
    ORDER BY meter_node_id NULLS FIRST
  `, tables.map(() => projectId));
  const budget = canonicalGroupRowBudget();
  const groups: CanonicalMeterGroup[] = [];
  let current: string[] = [];
  let currentRows = 0;
  for (const row of rows) {
    if (row.meter_node_id === null || row.meter_node_id === undefined) {
      groups.push({ nullMeter: true });
      continue;
    }
    const rowCount = Number(row.row_count ?? 0);
    if (current.length > 0 && currentRows + rowCount > budget) {
      groups.push({ meterNodeIds: current });
      current = [];
      currentRows = 0;
    }
    current.push(String(row.meter_node_id));
    currentRows += rowCount;
  }
  if (current.length > 0) groups.push({ meterNodeIds: current });
  return groups;
};

const canonicalGroupScope = (
  projectId: string,
  sources: readonly string[],
  timezone: string,
  group: CanonicalMeterGroup,
): CanonicalGroupScope => ({
  project: sqlQuoted(projectId),
  sources: `(${sources.map(sqlQuoted).join(", ")})`,
  timezone: sqlQuoted(timezone),
  meters: (column) => "meterNodeIds" in group
    ? `${column} IN (${group.meterNodeIds.map(sqlQuoted).join(", ")})`
    : `${column} IS NULL`,
});

/** This group's rows from the manifest sources of a Source table. */
const groupSourceRowsSql = (scope: CanonicalGroupScope, table: string, columns: readonly string[]): string => `
  SELECT ${columns.join(", ")}
  FROM ${table}
  WHERE project_id = ${scope.project}
    AND lower(source_sha256) IN ${scope.sources}
    AND ${scope.meters("meter_node_id")}`;

/** Import Batches with a canonical Tuya event reading on any meter of the Project. */
const readCanonicalEventBatchIds = async (
  connection: DuckDbModule.Connection,
  projectId: string,
): Promise<string[]> => (await duckDbAll(connection, `
  SELECT DISTINCT import_batch_id
  FROM normalized_meter_readings
  WHERE project_id = ? AND source_reading_kind = 'cumulative_energy_event' AND import_batch_id IS NOT NULL
  ORDER BY import_batch_id
`, [projectId])).map((row) => String(row.import_batch_id));

/**
 * Makes this group's rows in a canonical table equal to the `desired` rows of `ctes`, writing only the difference.
 * Identical rows are matched one to one, so a row that should appear twice stays twice.
 */
const applyCanonicalGroupRows = async (
  connection: DuckDbModule.Connection,
  input: {
    table: string;
    columns: readonly string[];
    ctes: string;
    desired: string;
    scope: CanonicalGroupScope;
  },
): Promise<void> => {
  const columns = input.columns.join(", ");
  const currentRows = `FROM ${input.table} WHERE project_id = ${input.scope.project} AND ${input.scope.meters("meter_node_id")}`;
  const sameRow = [...input.columns, "canonical_copy"]
    .map((column) => `current_row.${column} IS NOT DISTINCT FROM desired_row.${column}`)
    .join(" AND ");
  await duckDbExec(connection, `
    DELETE FROM ${input.table}
    WHERE rowid IN (
      WITH ${input.ctes},
      canonical_desired AS (
        SELECT ${columns}, ROW_NUMBER() OVER (PARTITION BY ${columns}) AS canonical_copy
        FROM ${input.desired}
      ),
      canonical_current AS (
        SELECT rowid AS canonical_rowid, ${columns}, ROW_NUMBER() OVER (PARTITION BY ${columns}) AS canonical_copy
        ${currentRows}
      )
      SELECT current_row.canonical_rowid
      FROM canonical_current current_row
      WHERE NOT EXISTS (SELECT 1 FROM canonical_desired desired_row WHERE ${sameRow})
    )
  `);
  await duckDbExec(connection, `
    INSERT INTO ${input.table} (${columns})
    WITH ${input.ctes}
    SELECT ${columns}
    FROM (
      SELECT ${columns} FROM ${input.desired}
      EXCEPT ALL
      SELECT ${columns} ${currentRows}
    )
  `);
};

/**
 * Flags this group's manifest raw readings that disagree with another manifest reading of the same meter and time;
 * every other raw reading of the group ends up unflagged. Only rows whose flag changes are written.
 */
const markRawOverlapConflicts = async (
  connection: DuckDbModule.Connection,
  scope: CanonicalGroupScope,
): Promise<void> => {
  const conflict = `(
    lower(target.source_sha256) IN ${scope.sources}
    AND target.event_time IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM raw_meter_readings candidate
      WHERE candidate.project_id = target.project_id
        AND ${scope.meters("candidate.meter_node_id")}
        AND lower(candidate.source_sha256) IN ${scope.sources}
        AND candidate.meter_node_id = target.meter_node_id
        AND candidate.event_time = target.event_time
        AND candidate.active_energy_kwh <> target.active_energy_kwh
    )
  )`;
  const groupRows = `target.project_id = ${scope.project} AND ${scope.meters("target.meter_node_id")}`;
  await duckDbExec(connection, `
    UPDATE raw_meter_readings target
    SET is_overlap_conflict = TRUE
    WHERE ${groupRows} AND target.is_overlap_conflict IS DISTINCT FROM TRUE AND ${conflict}
  `);
  await duckDbExec(connection, `
    UPDATE raw_meter_readings target
    SET is_overlap_conflict = FALSE
    WHERE ${groupRows} AND target.is_overlap_conflict IS DISTINCT FROM FALSE AND NOT COALESCE(${conflict}, FALSE)
  `);
};

/** Fails when two manifest sources covering the same span disagree about this group's readings or intervals. */
const assertNoAmbiguousOverlapConflicts = async (
  connection: DuckDbModule.Connection,
  scope: CanonicalGroupScope,
): Promise<void> => {
  try {
    await duckDbExec(connection, `
      WITH normalized_sourced AS (
        SELECT *, MAX(event_time) OVER (
          PARTITION BY project_id, meter_node_id, source_sha256
        ) AS source_coverage_end
        FROM (${groupSourceRowsSql(scope, "energy_source_normalized_readings", NORMALIZED_COLUMNS)})
      ),
      interval_sourced AS (
        SELECT *, MAX(interval_end) OVER (
          PARTITION BY project_id, meter_node_id, source_sha256
        ) AS source_coverage_end
        FROM (${groupSourceRowsSql(scope, "energy_source_interval_facts", FACT_COLUMNS)})
      )
      SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM normalized_sourced left_source
        JOIN normalized_sourced right_source
          ON right_source.project_id = left_source.project_id
          AND right_source.meter_node_id = left_source.meter_node_id
          AND right_source.event_time = left_source.event_time
          AND right_source.source_sha256 > left_source.source_sha256
          AND right_source.source_coverage_end = left_source.source_coverage_end
          AND right_source.active_energy_kwh IS DISTINCT FROM left_source.active_energy_kwh
      ) OR EXISTS (
        SELECT 1
        FROM interval_sourced left_source
        JOIN interval_sourced right_source
          ON right_source.project_id = left_source.project_id
          AND right_source.meter_node_id = left_source.meter_node_id
          AND right_source.interval_start = left_source.interval_start
          AND right_source.source_sha256 > left_source.source_sha256
          AND right_source.source_coverage_end = left_source.source_coverage_end
          AND (
            right_source.interval_end IS DISTINCT FROM left_source.interval_end
            OR right_source.usage_kwh IS DISTINCT FROM left_source.usage_kwh
            OR right_source.quality_status IS DISTINCT FROM left_source.quality_status
          )
      ) THEN error('ENERGYIQ_OVERLAP_CONFLICT_AMBIGUOUS') END
    `);
  } catch (error) {
    if (error instanceof Error && error.message.includes("ENERGYIQ_OVERLAP_CONFLICT_AMBIGUOUS")) {
      throw new Error("ENERGYIQ_OVERLAP_CONFLICT_AMBIGUOUS");
    }
    throw error;
  }
};

/**
 * One row per meter and time: the one from the source whose coverage of that meter ends latest, then by source file
 * and Import Batch.
 */
const preferredSourceRowsCtes = (input: {
  name: string;
  sourceSql: string;
  columns: readonly string[];
  timestampColumn: string;
  coverageColumn?: string;
}): string => `
  ${input.name}_source AS (${input.sourceSql}),
  ${input.name}_ranked_sources AS (
    SELECT *,
      MAX(${input.coverageColumn ?? input.timestampColumn}) OVER (
        PARTITION BY project_id, meter_node_id, source_sha256
      ) AS source_coverage_end
    FROM ${input.name}_source
  ),
  ${input.name}_ranked_rows AS (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY project_id, meter_node_id, ${input.timestampColumn}
      ORDER BY source_coverage_end DESC, source_file DESC, COALESCE(import_batch_id, '') DESC
    ) AS source_rank
    FROM ${input.name}_ranked_sources
  ),
  ${input.name} AS (
    SELECT ${input.columns.join(", ")}
    FROM ${input.name}_ranked_rows
    WHERE source_rank = 1
  )`;

const canonicalNormalizedCtes = (scope: CanonicalGroupScope): string => preferredSourceRowsCtes({
  name: "desired_normalized",
  sourceSql: groupSourceRowsSql(scope, "energy_source_normalized_readings", NORMALIZED_COLUMNS),
  columns: NORMALIZED_COLUMNS,
  timestampColumn: "event_time",
});

/** This group's canonical readings, as written by the readings pass. */
const groupNormalizedCte = (scope: CanonicalGroupScope): string => `
  group_normalized AS (
    SELECT ${NORMALIZED_COLUMNS.join(", ")}
    FROM normalized_meter_readings
    WHERE project_id = ${scope.project} AND ${scope.meters("meter_node_id")}
  )`;

/** Adjacent canonical cumulative readings, each pair classified against its meter's usual reporting interval. */
const cumulativePairsCtes = `
  cumulative_ordered AS (
    SELECT *,
      LAG(event_time) OVER series_order AS previous_event_time,
      LAG(active_energy_kwh) OVER series_order AS previous_active_energy_kwh
    FROM group_normalized
    WHERE source_reading_kind = 'cumulative_energy'
    WINDOW series_order AS (
      PARTITION BY project_id, resource, meter_node_id
      ORDER BY event_time
    )
  ),
  cumulative_unclassified AS (
    SELECT *,
      date_diff('millisecond', previous_event_time, event_time) / 60000.0 AS elapsed_minutes,
      active_energy_kwh - previous_active_energy_kwh AS raw_delta_kwh
    FROM cumulative_ordered
    WHERE previous_event_time IS NOT NULL
  ),
  cumulative_adjacent AS (
    SELECT *, median(elapsed_minutes) OVER (
      PARTITION BY project_id, resource, meter_node_id
    ) AS typical_elapsed_minutes
    FROM cumulative_unclassified
  ),
  cumulative_pairs AS (
    SELECT *, CASE
      WHEN raw_delta_kwh < 0 THEN 'negative_delta'
      WHEN elapsed_minutes > typical_elapsed_minutes + greatest(0.1, typical_elapsed_minutes * 0.01) THEN 'gap'
      WHEN elapsed_minutes < typical_elapsed_minutes - greatest(0.1, typical_elapsed_minutes * 0.01) THEN 'irregular_interval'
      ELSE 'ok'
    END AS quality_status
    FROM cumulative_adjacent
  )`;

/** Adjacent canonical Tuya event readings, each pair classified as real use, an idle spell or an outage. */
const eventPairsCtes = (): string => `
  event_ordered AS (
    SELECT *,
      LAG(event_time) OVER series_order AS previous_event_time,
      LAG(active_energy_kwh) OVER series_order AS previous_active_energy_kwh
    FROM group_normalized
    WHERE source_reading_kind = 'cumulative_energy_event'
    WINDOW series_order AS (
      PARTITION BY project_id, resource, meter_node_id
      ORDER BY event_time
    )
  ),
  event_pair_values AS (
    SELECT *,
      date_diff('millisecond', previous_event_time, event_time) AS elapsed_milliseconds,
      active_energy_kwh - previous_active_energy_kwh AS raw_delta_kwh
    FROM event_ordered
    WHERE previous_event_time IS NOT NULL
  ),
  event_classified AS (
    SELECT *,
      elapsed_milliseconds > ${TUYA_OUTAGE_MIN_HOURS * 3_600_000}
        AND raw_delta_kwh >= ${TUYA_OUTAGE_MIN_KWH} AS is_quiet_with_use,
      MAX(CASE WHEN elapsed_milliseconds BETWEEN ${TUYA_RATE_MIN_PAIR_MS} AND ${TUYA_RATE_MAX_PAIR_MS} AND raw_delta_kwh > 0
        THEN raw_delta_kwh * ${TUYA_REPORT_SLOT_MS}.0 / elapsed_milliseconds END) OVER (
        PARTITION BY project_id, resource, meter_node_id
      ) AS hourly_peak_kwh,
      CAST(LEAST(${TUYA_REPORT_SLOT_MS}, COALESCE(MEDIAN(CASE WHEN elapsed_milliseconds BETWEEN 60000 AND ${TUYA_RATE_MAX_PAIR_MS}
        THEN elapsed_milliseconds END) OVER (PARTITION BY project_id, resource, meter_node_id), ${TUYA_REPORT_SLOT_MS})) AS BIGINT) AS report_slot_ms
    FROM event_pair_values
  ),
  event_pairs AS (
    SELECT * EXCLUDE (is_quiet_with_use, hourly_peak_kwh),
      COALESCE(
        is_quiet_with_use
          AND hourly_peak_kwh > 0
          AND raw_delta_kwh <= ${TUYA_IDLE_CLOSING_MAX_HOURLY_PEAKS} * hourly_peak_kwh,
        FALSE
      ) AS is_idle_then_use,
      COALESCE(is_quiet_with_use, FALSE)
        AND NOT COALESCE(
          hourly_peak_kwh > 0 AND raw_delta_kwh <= ${TUYA_IDLE_CLOSING_MAX_HOURLY_PEAKS} * hourly_peak_kwh,
          FALSE
        ) AS is_outage
    FROM event_classified
  )`;

/**
 * This group's canonical intervals: the preferred Source intervals, with cumulative ones replaced by one per pair of
 * adjacent canonical cumulative readings, and those of Tuya event batches replaced by 15-minute intervals resampled
 * from the readings.
 */
const canonicalIntervalCtes = (scope: CanonicalGroupScope, eventBatchIds: readonly string[]): string => `
  ${groupNormalizedCte(scope)},
  ${preferredSourceRowsCtes({
    name: "preferred_intervals",
    sourceSql: groupSourceRowsSql(scope, "energy_source_interval_facts", FACT_COLUMNS),
    columns: FACT_COLUMNS,
    timestampColumn: "interval_start",
    coverageColumn: "interval_end",
  })},
  ${cumulativePairsCtes},
  cumulative_intervals AS (
    SELECT
      workspace_id, project_id, import_batch_id, resource, meter_node_id, scope_id,
      level_node_id AS parent_node_id, level_node_id, device_name,
      category AS appliance, device_name AS circuit_name, category, meter_role,
      'cumulative_energy' AS source_reading_kind,
      previous_event_time AS interval_start, event_time AS interval_end, elapsed_minutes,
      active_energy_kwh, previous_active_energy_kwh, raw_delta_kwh,
      CASE WHEN quality_status IN ('ok', 'gap') THEN raw_delta_kwh ELSE NULL END AS usage_kwh,
      CASE WHEN quality_status IN ('ok', 'gap') THEN raw_delta_kwh / (elapsed_minutes / 60.0) ELSE NULL END AS average_kw,
      quality_status,
      CAST(timezone(${scope.timezone}, previous_event_time) AS DATE) AS local_date,
      CAST(date_part('hour', timezone(${scope.timezone}, previous_event_time)) AS INTEGER) AS local_hour,
      CASE WHEN date_part('isodow', timezone(${scope.timezone}, previous_event_time)) IN (6, 7)
        THEN 'weekend' ELSE 'weekday' END AS day_type,
      CAST(NULL AS BOOLEAN) AS is_operating,
      source_file, source_sha256
    FROM cumulative_pairs
  ),
  ${eventPairsCtes()},
  -- An idle spell becomes two segments: nothing used until the meter's final report slot, then the whole delta in it.
  event_segments AS (
    SELECT * FROM event_pairs WHERE NOT is_idle_then_use
    UNION ALL BY NAME
    SELECT * REPLACE (
      event_time - report_slot_ms * INTERVAL '1 millisecond' AS event_time,
      elapsed_milliseconds - report_slot_ms AS elapsed_milliseconds,
      CAST(0 AS DOUBLE) AS raw_delta_kwh
    ) FROM event_pairs WHERE is_idle_then_use
    UNION ALL BY NAME
    SELECT * REPLACE (
      event_time - report_slot_ms * INTERVAL '1 millisecond' AS previous_event_time,
      report_slot_ms AS elapsed_milliseconds
    ) FROM event_pairs WHERE is_idle_then_use
  ),
  event_contributions AS (
    SELECT
      pairs.*,
      grid.interval_start,
      grid.interval_start + INTERVAL '15 minutes' AS interval_end,
      greatest(pairs.previous_event_time, grid.interval_start) AS overlap_start,
      least(pairs.event_time, grid.interval_start + INTERVAL '15 minutes') AS overlap_end,
      date_diff(
        'millisecond',
        greatest(pairs.previous_event_time, grid.interval_start),
        least(pairs.event_time, grid.interval_start + INTERVAL '15 minutes')
      ) AS overlap_milliseconds
    FROM event_segments pairs
    CROSS JOIN LATERAL generate_series(
      time_bucket(INTERVAL '15 minutes', pairs.previous_event_time),
      time_bucket(INTERVAL '15 minutes', pairs.event_time - INTERVAL '1 microsecond'),
      INTERVAL '15 minutes'
    ) AS grid(interval_start)
    WHERE pairs.elapsed_milliseconds > 0
  ),
  event_aggregated AS (
    SELECT
      project_id, resource, meter_node_id, interval_start,
      interval_start + INTERVAL '15 minutes' AS interval_end,
      SUM(overlap_milliseconds) AS covered_milliseconds,
      COUNT(*) FILTER (WHERE raw_delta_kwh < 0) AS negative_pair_count,
      BOOL_OR(is_outage) AS estimated,
      ARG_MAX(workspace_id, event_time) AS workspace_id,
      ARG_MAX(import_batch_id, event_time) AS import_batch_id,
      ARG_MAX(scope_id, event_time) AS scope_id,
      ARG_MAX(level_node_id, event_time) AS level_node_id,
      ARG_MAX(device_name, event_time) AS device_name,
      ARG_MAX(category, event_time) AS category,
      ARG_MAX(meter_role, event_time) AS meter_role,
      ARG_MAX(source_file, event_time) AS source_file,
      ARG_MAX(source_sha256, event_time) AS source_sha256,
      ARG_MIN(
        previous_active_energy_kwh + raw_delta_kwh * (
          date_diff('millisecond', previous_event_time, overlap_start)::DOUBLE
          / elapsed_milliseconds
        ),
        overlap_start
      ) AS previous_active_energy_kwh,
      SUM(raw_delta_kwh * (overlap_milliseconds::DOUBLE / elapsed_milliseconds)) AS usage_kwh
    FROM event_contributions
    GROUP BY project_id, resource, meter_node_id, interval_start
  ),
  event_intervals AS (
    SELECT
      workspace_id, project_id, import_batch_id, resource, meter_node_id, scope_id,
      level_node_id AS parent_node_id, level_node_id, device_name,
      category AS appliance, device_name AS circuit_name, category, meter_role,
      'interval_usage' AS source_reading_kind,
      interval_start, interval_end, 15.0 AS elapsed_minutes,
      previous_active_energy_kwh + usage_kwh AS active_energy_kwh,
      previous_active_energy_kwh,
      usage_kwh AS raw_delta_kwh,
      usage_kwh,
      usage_kwh * 4.0 AS average_kw,
      CASE WHEN estimated THEN 'gap' ELSE 'ok' END AS quality_status,
      CAST(timezone(${scope.timezone}, interval_start) AS DATE) AS local_date,
      CAST(date_part('hour', timezone(${scope.timezone}, interval_start)) AS INTEGER) AS local_hour,
      CASE WHEN date_part('isodow', timezone(${scope.timezone}, interval_start)) IN (6, 7)
        THEN 'weekend' ELSE 'weekday' END AS day_type,
      CAST(NULL AS BOOLEAN) AS is_operating,
      source_file, source_sha256
    FROM event_aggregated
    WHERE abs(covered_milliseconds - 900000) <= 1
      AND negative_pair_count = 0
      AND usage_kwh >= -0.000000001
  ),
  desired_intervals_kept AS (
    SELECT ${FACT_COLUMNS.join(", ")} FROM preferred_intervals
    WHERE source_reading_kind IS DISTINCT FROM 'cumulative_energy'
    UNION ALL
    SELECT ${FACT_COLUMNS.join(", ")} FROM cumulative_intervals
  ),
  desired_intervals AS (
    SELECT ${FACT_COLUMNS.join(", ")} FROM desired_intervals_kept
    ${eventBatchIds.length > 0
      ? `WHERE NOT COALESCE(import_batch_id IN (${eventBatchIds.map(sqlQuoted).join(", ")}), FALSE)`
      : ""}
    UNION ALL
    SELECT ${FACT_COLUMNS.join(", ")} FROM event_intervals
  )`;

/**
 * This group's canonical quality events: the manifest Source events, with the derived cumulative and Tuya events
 * (first readings, gaps, drops, outages, the resampling summary) worked out again from the canonical readings.
 */
const canonicalQualityCtes = (scope: CanonicalGroupScope): string => `
  ${groupNormalizedCte(scope)},
  ${cumulativePairsCtes},
  ${eventPairsCtes()},
  group_source_quality AS (${groupSourceRowsSql(scope, "energy_source_quality_events", QUALITY_COLUMNS)}),
  desired_quality AS (
    SELECT ${QUALITY_COLUMNS.join(", ")} FROM group_source_quality
    WHERE NOT COALESCE(source_reading_kind = 'cumulative_energy'
        AND code IN ('boundary', 'gap', 'irregular_interval', 'negative_delta'), FALSE)
      AND NOT COALESCE(source_reading_kind = 'cumulative_energy_event'
        AND code IN ('boundary', 'negative_delta', 'gap', 'tuya_event_readings_resampled'), FALSE)
    UNION ALL
    SELECT
      workspace_id, project_id, import_batch_id, meter_node_id, device_name, event_time,
      'boundary' AS code, 'warning' AS severity,
      json_object('reason', 'No previous canonical cumulative reading exists in this Project.') AS details_json,
      'cumulative_energy' AS source_reading_kind,
      source_sha256
    FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY project_id, resource, meter_node_id
        ORDER BY event_time
      ) AS reading_rank
      FROM group_normalized
      WHERE source_reading_kind = 'cumulative_energy'
    ) ranked_readings
    WHERE reading_rank = 1
    UNION ALL
    SELECT
      workspace_id, project_id, import_batch_id, meter_node_id, device_name, event_time,
      quality_status AS code,
      CASE WHEN quality_status = 'negative_delta' THEN 'error' ELSE 'warning' END AS severity,
      json_object('elapsedMinutes', elapsed_minutes, 'rawDeltaKwh', raw_delta_kwh) AS details_json,
      'cumulative_energy' AS source_reading_kind,
      source_sha256
    FROM cumulative_pairs
    WHERE quality_status <> 'ok'
    UNION ALL
    SELECT
      workspace_id, project_id, import_batch_id, meter_node_id, device_name, event_time,
      'boundary' AS code, 'warning' AS severity,
      json_object('reason', 'No earlier canonical Tuya cumulative event exists in this Project.') AS details_json,
      'cumulative_energy_event' AS source_reading_kind,
      source_sha256
    FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY project_id, resource, meter_node_id
        ORDER BY event_time
      ) AS reading_rank
      FROM group_normalized
      WHERE source_reading_kind = 'cumulative_energy_event'
    ) ranked_events
    WHERE reading_rank = 1
    UNION ALL
    SELECT
      workspace_id, project_id, import_batch_id, meter_node_id, device_name, event_time,
      'negative_delta' AS code, 'error' AS severity,
      json_object(
        'intervalStart', previous_event_time,
        'intervalEnd', event_time,
        'rawDeltaKwh', raw_delta_kwh
      ) AS details_json,
      'cumulative_energy_event' AS source_reading_kind,
      source_sha256
    FROM event_pairs
    WHERE raw_delta_kwh < 0
    UNION ALL
    -- One record per outage: when the meter went quiet, when it came back and how much it counted meanwhile.
    SELECT
      workspace_id, project_id, import_batch_id, meter_node_id, device_name, event_time,
      'gap' AS code, 'warning' AS severity,
      json_object(
        'intervalStart', previous_event_time,
        'intervalEnd', event_time,
        'elapsedMinutes', elapsed_milliseconds / 60000.0,
        'rawDeltaKwh', raw_delta_kwh,
        'reason', 'offline_catch_up_estimated'
      ) AS details_json,
      'cumulative_energy_event' AS source_reading_kind,
      source_sha256
    FROM event_pairs
    WHERE is_outage
    UNION ALL
    SELECT
      workspace_id, project_id, import_batch_id, meter_node_id, device_name, event_time,
      'tuya_event_readings_resampled' AS code, 'warning' AS severity,
      json_object(
        'method', 'piecewise_linear_cumulative_interpolation',
        'targetIntervalMinutes', 15,
        'sourceReadingCount', source_reading_count,
        'sourceBatchCount', source_batch_count,
        'emittedIntervalCount', emitted_interval_count,
        'sourceCoverageFrom', source_coverage_from,
        'sourceCoverageTo', source_coverage_to,
        'partialBoundaryIntervalsExcluded', true
      ) AS details_json,
      'cumulative_energy_event' AS source_reading_kind,
      source_sha256
    FROM (
      SELECT
        readings.workspace_id,
        readings.project_id,
        ARG_MAX(readings.import_batch_id, readings.event_time) AS import_batch_id,
        readings.meter_node_id,
        ARG_MAX(readings.device_name, readings.event_time) AS device_name,
        MAX(readings.event_time) AS event_time,
        COUNT(*) AS source_reading_count,
        COUNT(DISTINCT readings.import_batch_id) AS source_batch_count,
        MIN(readings.event_time) AS source_coverage_from,
        MAX(readings.event_time) AS source_coverage_to,
        ARG_MAX(readings.source_sha256, readings.event_time) AS source_sha256,
        (
          SELECT COUNT(*)
          FROM energy_interval_facts facts
          WHERE facts.project_id = readings.project_id
            AND ${scope.meters("facts.meter_node_id")}
            AND facts.meter_node_id = readings.meter_node_id
            AND facts.source_reading_kind = 'interval_usage'
        ) AS emitted_interval_count
      FROM group_normalized readings
      WHERE readings.source_reading_kind = 'cumulative_energy_event'
      GROUP BY readings.workspace_id, readings.project_id, readings.meter_node_id
    ) meter_summary
  )`;

const assertExpectedPreviousFactState = async (
  connection: DuckDbModule.Connection,
  input: EnergyFactProjectMaterializationWrite,
): Promise<void> => {
  const row = await duckDbGet(connection, `
    SELECT data_snapshot_id
    FROM energy_project_fact_state
    WHERE project_id = ?
  `, [input.projectId]);
  if (typeof row.data_snapshot_id !== "string") return;
  if (row.data_snapshot_id !== input.expectedPreviousDataSnapshotId
    && row.data_snapshot_id !== input.snapshotFactScope.dataSnapshotId) {
    throw new Error(`ENERGYIQ_SNAPSHOT_STALE:${row.data_snapshot_id}`);
  }
};

const writeProjectFactState = async (
  connection: DuckDbModule.Connection,
  scope: EnergyIqSnapshotFactScope,
): Promise<void> => {
  const integrity = await duckDbGet(connection, energyCanonicalIntervalIntegritySql(scope));
  const canonicalIntervalCount = requiredNonNegativeInteger(integrity.canonical_interval_count);
  const canonicalIntervalDigest = requiredSha256(integrity.canonical_interval_digest);
  await duckDbRun(connection, `
    INSERT INTO energy_project_fact_state (
      project_id, workspace_id, data_snapshot_id, manifest_fingerprint,
      source_sha256_json, fact_writer_contract_version,
      canonical_interval_count, canonical_interval_digest, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, current_timestamp)
    ON CONFLICT (project_id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      data_snapshot_id = excluded.data_snapshot_id,
      manifest_fingerprint = excluded.manifest_fingerprint,
      source_sha256_json = excluded.source_sha256_json,
      fact_writer_contract_version = excluded.fact_writer_contract_version,
      canonical_interval_count = excluded.canonical_interval_count,
      canonical_interval_digest = excluded.canonical_interval_digest,
      updated_at = excluded.updated_at
  `, [
    scope.projectId,
    scope.workspaceId,
    scope.dataSnapshotId,
    scope.manifestFingerprint,
    JSON.stringify(scope.sourceSha256.map((value) => value.toLocaleLowerCase())),
    ENERGY_FACT_WRITER_CONTRACT_VERSION,
    canonicalIntervalCount,
    canonicalIntervalDigest,
  ]);
};

const requiredNonNegativeInteger = (value: unknown): number => {
  const numeric = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE");
  }
  return numeric;
};

const requiredSha256 = (value: unknown): string => {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new Error("ENERGYIQ_SNAPSHOT_FACTS_UNAVAILABLE");
  }
  return value;
};

const deleteExistingBatch = async (
  connection: DuckDbModule.Connection,
  input: EnergyFactScopedBatchWrite,
): Promise<void> => {
  for (const table of [
    "raw_meter_readings",
    "energy_source_normalized_readings",
    "normalized_meter_readings",
    "energy_source_interval_facts",
    "energy_interval_facts",
  ]) {
    await duckDbRun(connection, `DELETE FROM ${table} WHERE project_id = ? AND (import_batch_id = ? OR source_sha256 = ?)`, [
      input.projectId,
      input.importBatchId,
      input.sourceSha256,
    ]);
  }
  for (const table of ["energy_source_quality_events", "energy_quality_events"]) {
    await duckDbRun(connection, `DELETE FROM ${table} WHERE project_id = ? AND import_batch_id = ?`, [
      input.projectId,
      input.importBatchId,
    ]);
  }
};

/**
 * Tuya meters report their running total about once an hour, and only when it has moved; an idle meter can stay quiet
 * for hours. A quiet spell that ends with energy used is different: the meter was offline and its first reading back
 * carries everything it counted meanwhile. That energy is real, but when it was used is not known, so the 15-minute
 * intervals it is spread across are kept as an estimate ('gap'): they count in totals, never as real readings.
 * Two readings with the same total are the opposite case: nothing was used between them, however long apart they are,
 * so that span is real readings of 0 kWh ('ok'), never an outage. Only time after a meter's last reading is unknown.
 */
export const TUYA_OUTAGE_MIN_HOURS = 3;
export const TUYA_OUTAGE_MIN_KWH = 0.05;
/**
 * A lighting circuit is idle all day and its meter sends nothing: its total does not move, or the meter loses power with
 * its lights. The evening's first reading then carries only what the lights used since they came back on. When that is
 * no more than this many of the meter's busiest hours, the spell was idle, not an outage: nothing was used until the
 * final report slot, which holds the whole delta. Real outages carry far more than one hour's worth.
 *
 * The busiest hour is a rate (kWh per hour) from readings 10-90 minutes apart, so a meter that reports every 15 minutes
 * is measured as fairly as one that reports hourly. The final slot is the meter's usual reporting interval, at most an
 * hour, so a 15-minute meter's evening reading is not spread back over an hour before the lights came on.
 */
export const TUYA_IDLE_CLOSING_MAX_HOURLY_PEAKS = 1.5;
const TUYA_REPORT_SLOT_MS = 3_600_000;
const TUYA_RATE_MIN_PAIR_MS = 600_000;
const TUYA_RATE_MAX_PAIR_MS = 5_400_000;

const RAW_COLUMNS = [
  "workspace_id", "project_id", "import_batch_id", "resource", "device_name", "meter_node_id", "scope_id",
  "event_time", "active_energy_kwh", "source_file", "source_sha256", "source_row_number",
  "is_valid", "validation_error", "is_overlap_conflict",
] as const;
const NORMALIZED_COLUMNS = [
  "workspace_id", "project_id", "import_batch_id", "resource", "meter_node_id", "scope_id", "level_node_id",
  "device_name", "category", "meter_role", "event_time", "active_energy_kwh", "source_file", "source_sha256", "source_row_number",
  "source_reading_kind",
] as const;
const FACT_COLUMNS = [
  "workspace_id", "project_id", "import_batch_id", "resource", "meter_node_id", "scope_id", "parent_node_id", "level_node_id",
  "device_name", "appliance", "circuit_name", "category", "meter_role", "source_reading_kind",
  "interval_start", "interval_end", "elapsed_minutes", "active_energy_kwh", "previous_active_energy_kwh",
  "raw_delta_kwh", "usage_kwh", "average_kw", "quality_status", "local_date", "local_hour", "day_type",
  "is_operating", "source_file", "source_sha256",
] as const;
const QUALITY_COLUMNS = [
  "workspace_id", "project_id", "import_batch_id", "meter_node_id", "source_label", "event_time", "code", "severity", "details_json",
  "source_reading_kind", "source_sha256",
] as const;

const rawValues = (row: EnergyRawReadingWrite): unknown[] => [
  row.workspaceId, row.projectId, row.importBatchId, row.resource, row.sourceLabel,
  row.meterPointId ?? null, row.scopeId ?? null, row.eventTime ?? null,
  row.activeEnergyKwh ?? null, row.sourceFile, row.sourceSha256, row.sourceRowNumber,
  row.isValid, row.validationError ?? null, row.isOverlapConflict,
];
const normalizedValues = (row: EnergyNormalizedReadingWrite): unknown[] => [
  row.workspaceId, row.projectId, row.importBatchId, row.resource, row.meterPointId,
  row.scopeId, row.parentNodeId ?? null, row.sourceLabel, row.category, row.meterRole,
  row.eventTime, row.activeEnergyKwh, row.sourceFile, row.sourceSha256, row.sourceRowNumber,
  row.sourceReadingKind,
];
const factValues = (row: EnergyIntervalFactWrite): unknown[] => [
  row.workspaceId, row.projectId, row.importBatchId, row.resource, row.meterPointId, row.scopeId,
  row.parentNodeId ?? null, row.parentNodeId ?? null, row.sourceLabel, row.category, row.sourceLabel,
  row.category, row.meterRole, row.sourceReadingKind, row.intervalStart, row.intervalEnd,
  row.elapsedMinutes, row.activeEnergyKwh, row.previousActiveEnergyKwh, row.rawDeltaKwh,
  row.usageKwh ?? null, row.averageKw ?? null, row.qualityStatus, row.localDate, row.localHour,
  row.dayType, row.isOperating ?? null, row.sourceFile, row.sourceSha256,
];
const qualityValues = (row: EnergyQualityEventWrite, sourceSha256: string): unknown[] => [
  row.workspaceId, row.projectId, row.importBatchId, row.meterPointId ?? null,
  row.sourceLabel ?? null, row.eventTime ?? null, row.code, row.severity, JSON.stringify(row.details),
  row.sourceReadingKind, sourceSha256,
];

const insertRows = async (
  connection: DuckDbModule.Connection,
  table: string,
  columns: readonly string[],
  rows: unknown[][],
  csvPath: string,
): Promise<void> => {
  if (rows.length === 0) return;
  requireSqlIdentifier(table);
  for (const column of columns) requireSqlIdentifier(column);
  const file = openSync(csvPath, "wx", 0o600);
  try {
    let buffered = "";
    for (const row of rows) {
      if (row.length !== columns.length) throw new Error("ENERGYIQ_FACT_BULK_ROW_WIDTH_INVALID");
      buffered += `${row.map(serializeCsvValue).join(",")}\n`;
      if (buffered.length >= 1_048_576) {
        writeSync(file, buffered, undefined, "utf8");
        buffered = "";
      }
    }
    if (buffered.length > 0) writeSync(file, buffered, undefined, "utf8");
  } finally {
    closeSync(file);
  }
  await duckDbRunFinalized(connection, `
    COPY ${table} (${columns.join(",")})
    FROM '${sqlStringLiteral(normalizeDuckDbFilePath(csvPath))}'
    (FORMAT CSV, HEADER FALSE, DELIMITER ',', QUOTE '"', ESCAPE '"',
     NULL '${ENERGY_FACT_CSV_NULL}', ALLOW_QUOTED_NULLS FALSE)
  `);
};

const duckDbRunFinalized = async (
  connection: DuckDbModule.Connection,
  sql: string,
): Promise<void> => await new Promise((resolvePromise, reject) => {
  let statement: DuckDbModule.Statement;
  statement = connection.run(sql, (runError) => {
    statement.finalize((finalizeError) => {
      if (runError) reject(runError);
      else if (finalizeError) reject(finalizeError);
      else resolvePromise();
    });
  });
});

const ENERGY_FACT_CSV_NULL = "__ENERGYIQ_NULL_99C82A35F37C4EA0__";

const serializeCsvValue = (value: unknown): string => {
  if (value === null) return ENERGY_FACT_CSV_NULL;
  if (typeof value === "string") {
    if (value.includes("\0")) throw new Error("ENERGYIQ_FACT_BULK_STRING_INVALID");
    return `"${value.replaceAll('"', '""')}"`;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("ENERGYIQ_FACT_BULK_NUMBER_INVALID");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  throw new Error("ENERGYIQ_FACT_BULK_VALUE_INVALID");
};

const requireSqlIdentifier = (value: string): void => {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error("ENERGYIQ_FACT_BULK_IDENTIFIER_INVALID");
};

const normalizeDuckDbFilePath = (value: string): string => resolve(value).replaceAll("\\", "/");
const sqlStringLiteral = (value: string): string => value.replaceAll("'", "''");
const sqlQuoted = (value: string): string => `'${sqlStringLiteral(value)}'`;

const cleanupBulkRoot = (root: string): void => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
    const retry = setTimeout(() => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // DuckDB's cached Windows Database handle can release COPY files after this request returns.
      }
    }, 1_000);
    retry.unref();
  }
};

const duckDbRun = async (
  connection: DuckDbModule.Connection,
  sql: string,
  params: unknown[] = [],
): Promise<void> => await new Promise((resolvePromise, reject) => {
  connection.run(sql, ...params, (error) => error ? reject(error) : resolvePromise());
});

/**
 * Runs SQL without a prepared statement. A prepared statement keeps its query's working memory (window partitions,
 * hash tables) until the garbage collector frees its JavaScript object, which can be many statements later; inside
 * the publication's long transaction that piled up until DuckDB ran out of memory. exec frees it when the statement
 * ends. It takes no parameters and returns no rows, so the statements given to it carry escaped literals.
 */
const duckDbExec = async (connection: DuckDbModule.Connection, sql: string): Promise<void> =>
  await new Promise((resolvePromise, reject) => {
    connection.exec(sql, (error) => error ? reject(error) : resolvePromise());
  });

const duckDbClose = async (connection: DuckDbModule.Connection): Promise<void> =>
  await new Promise((resolvePromise, reject) => {
    connection.close((error) => error ? reject(error) : resolvePromise());
  });

const duckDbGet = async (
  connection: DuckDbModule.Connection,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>> => await new Promise((resolvePromise, reject) => {
  connection.all(sql, ...params, (error: DuckDbModule.DuckDbError | null, rows: DuckDbModule.TableData) => error
    ? reject(error)
    : resolvePromise((rows[0] ?? {}) as Record<string, unknown>));
});

const duckDbAll = async (
  connection: DuckDbModule.Connection,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> => await new Promise((resolvePromise, reject) => {
  connection.all(sql, ...params, (error: DuckDbModule.DuckDbError | null, rows: DuckDbModule.TableData) => error
    ? reject(error)
    : resolvePromise(rows as Record<string, unknown>[]));
});

const ignoreAlreadyClosed = (error: unknown): void => {
  if (error instanceof Error && error.message.includes("already closed")) return;
  throw error;
};

const elapsedMs = (startedAt: number): number => roundedMs(performance.now() - startedAt);
const roundedMs = (durationMs: number): number => Math.round(durationMs * 1_000) / 1_000;
