import { createHash, createHmac, randomUUID } from "node:crypto";

/**
 * Cumulative import energy, in the order a model is searched. Single-phase meters name it `total_forward_energy`;
 * Tuya's three-phase meters (category zndb) name it `forward_energy_total`. The first one a device defines is used.
 */
export const TUYA_ENERGY_CODES = ["total_forward_energy", "forward_energy_total"] as const;
const TUYA_POWER_CODE = "cur_power" as const;
/**
 * Three-phase meters (and some single-phase ones) report each phase as one value holding its voltage, current and power
 * together; see parsePhaseVoltage for the two forms Tuya publishes.
 */
const TUYA_PHASE_CODES = ["phase_a", "phase_b", "phase_c"] as const;
/** Single-phase meters, plugs and breakers: the voltage alone, an integer in the model's scale (usually tenths of a volt). */
const TUYA_VOLTAGE_CODE = "cur_voltage" as const;
/** A phase value outside this range is not a mains voltage (a bad decode, or a test value): it is left out, not trusted. */
const TUYA_MAX_VOLTS = 500;
/** Largest device list one sync accepts: several sites' worth, still small enough to hold a day's readings in memory. */
const TUYA_MAX_SYNC_DEVICES = 200;
const EMPTY_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const TUYA_REPORT_LOG_ARTIFACT_VERSION = "energyiq-tuya-report-log-artifact-v1" as const;
export const TUYA_SINGAPORE_ENDPOINT = "https://openapi-sg.iotbing.com" as const;

export type TuyaDeviceBinding = {
  deviceId: string;
  sourceLabel: string;
};

export type TuyaReportLog = {
  code: string;
  eventTime: number;
  value: unknown;
};

export type TuyaPropertyEvidence = {
  code: string;
  name?: string;
  type?: string;
  scale: number;
  unit: string;
};

export type TuyaReportLogArtifact = {
  schemaVersion: typeof TUYA_REPORT_LOG_ARTIFACT_VERSION;
  provider: "tuya";
  region: "sg";
  endpoint: typeof TUYA_SINGAPORE_ENDPOINT;
  createdAt: string;
  request: {
    startTime: number;
    endTime: number;
    codes: string[];
    deviceCount: number;
  };
  devices: Array<{
    sourceLabel: string;
    properties: TuyaDeviceProperties;
    logs: TuyaReportLog[];
  }>;
};

export type TuyaDeviceProperties = {
  /** The cumulative energy reading the sync imports, whichever code the device uses for it. */
  totalForwardEnergy: TuyaPropertyEvidence;
  /** Recorded when the device has it; a sync no longer fetches its history, which nothing imports. */
  currentPower?: TuyaPropertyEvidence;
  /** Present on three-phase meters: the phase codes the device defines. */
  phaseCodes?: string[];
};

export type TuyaCredentials = {
  accessId: string;
  accessSecret: string;
};

export type TuyaEnergySyncInput = {
  startTime: number;
  endTime: number;
  devices: TuyaDeviceBinding[];
  /** The Project's own account when it was connected in the app; the server environment account otherwise. */
  credentials?: TuyaCredentials;
  signal?: AbortSignal;
};

export type TuyaDeviceSummary = {
  id: string;
  name: string;
  productName?: string;
  category?: string;
  online: boolean;
  /** Tuya's `sub` flag: the device reaches the cloud through a gateway (a Zigbee meter). Absent when the list does not say. */
  sub?: boolean;
  /** The gateway's device ID, for the device lists that name it (`gateway_id`). Server only, like every device ID. */
  gatewayId?: string;
};

export type TuyaEnergyDeviceCheck =
  | { ok: true; phases: 1 | 3 }
  | { ok: false; reason: string };

export type TuyaOpenApiClient = {
  syncEnergyReadings(input: TuyaEnergySyncInput): Promise<TuyaReportLogArtifact>;
  /** Every device the cloud project can see, so an administrator can pick one per meter. */
  listDevices(input?: { signal?: AbortSignal }): Promise<TuyaDeviceSummary[]>;
  /** Whether a device reports the cumulative energy and power readings a sync needs. */
  checkEnergyDevice(deviceId: string, signal?: AbortSignal): Promise<TuyaEnergyDeviceCheck>;
  /**
   * Each device's current cumulative energy, as the cloud holds it now: one request per device, no history. The same
   * request also asks for the device's voltage when its model has one.
   */
  readLatestEnergy(input: { devices: TuyaDeviceBinding[]; signal?: AbortSignal }): Promise<TuyaLatestEnergyReading[]>;
  /**
   * The device IDs of a gateway's sub-devices (GET /v1.0/devices/{device_id}/sub-devices), to know which gateway each
   * Zigbee meter is behind. One request per gateway; called about once a day.
   */
  listSubDevices?(gatewayId: string, signal?: AbortSignal): Promise<string[]>;
};

export type TuyaVoltageReading = {
  /**
   * Volts per phase, phase A first: one value for a single-phase meter, three for a three-phase one. Null for a phase
   * whose value Tuya did not give or that could not be decoded.
   */
  phases: Array<number | null>;
  /** When the device last reported a voltage. */
  reportedAt?: string;
};

export type TuyaLatestEnergyReading = {
  sourceLabel: string;
  /** Absent when the device could not be read; the others still count. */
  energyKwh?: number;
  /** When the device last reported that value, which can be well before now for an offline device. */
  reportedAt?: string;
  /** Present when the device's model has a voltage and the cloud gave at least one phase of it. */
  voltage?: TuyaVoltageReading;
  error?: string;
};

type TuyaClientOptions = {
  accessId: string;
  accessSecret: string;
  endpoint?: string;
  fetch?: typeof fetch;
  now?: () => number;
  nonce?: () => string;
  sleep?: (milliseconds: number) => Promise<void>;
  requestTimeoutMs?: number;
};

type TuyaEnvelope = {
  success?: boolean;
  result?: unknown;
  code?: unknown;
  msg?: unknown;
};

type TuyaToken = {
  value: string;
  expiresAt: number;
};

class TuyaOpenApiError extends Error {
  constructor(
    message: string,
    readonly tuyaCode?: string,
  ) {
    super(message);
  }
}

/** The client for a sync: the Project's own account when it has one, the server environment account otherwise. */
export const createTuyaOpenApiClientFor = (credentials?: TuyaCredentials): TuyaOpenApiClient =>
  credentials ? createTuyaOpenApiClient(credentials) : createTuyaOpenApiClientFromEnv();

export const createTuyaOpenApiClientFromEnv = (
  env: NodeJS.ProcessEnv = process.env,
): TuyaOpenApiClient => {
  const accessId = env.ENERGYIQ_TUYA_ACCESS_ID?.trim();
  const accessSecret = env.ENERGYIQ_TUYA_ACCESS_SECRET?.trim();
  if (!accessId) throw new Error("ENERGYIQ_TUYA_ACCESS_ID_REQUIRED");
  if (!accessSecret) throw new Error("ENERGYIQ_TUYA_ACCESS_SECRET_REQUIRED");
  const endpoint = env.ENERGYIQ_TUYA_ENDPOINT?.trim();
  if (endpoint && endpoint !== TUYA_SINGAPORE_ENDPOINT) {
    throw new Error("ENERGYIQ_TUYA_ENDPOINT_INVALID");
  }
  return createTuyaOpenApiClient({
    accessId,
    accessSecret,
    ...(endpoint ? { endpoint } : {}),
  });
};

export const createTuyaOpenApiClient = (options: TuyaClientOptions): TuyaOpenApiClient => {
  const endpoint = (options.endpoint ?? TUYA_SINGAPORE_ENDPOINT).replace(/\/$/u, "");
  if (endpoint !== TUYA_SINGAPORE_ENDPOINT) throw new Error("ENERGYIQ_TUYA_ENDPOINT_INVALID");
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const nonce = options.nonce ?? randomUUID;
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0 || requestTimeoutMs > 120_000) {
    throw new Error("ENERGYIQ_TUYA_REQUEST_TIMEOUT_INVALID");
  }
  let token: TuyaToken | undefined;
  let tokenRequest: Promise<string> | undefined;

  const signedGet = async (
    path: string,
    query: Record<string, string>,
    accessToken?: string,
    signal?: AbortSignal,
  ): Promise<TuyaEnvelope> => {
    const signedUrl = canonicalTuyaUrl(path, query);
    const requestUrl = encodedTuyaUrl(path, query);
    let lastError: unknown;
    for (let attempt = 0; attempt < TUYA_RATE_LIMIT_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) throw new Error("ENERGYIQ_TUYA_REQUEST_ABORTED");
      const timestamp = String(now());
      const requestNonce = nonce();
      const sign = signTuyaRequest({
        accessId: options.accessId,
        accessSecret: options.accessSecret,
        ...(accessToken ? { accessToken } : {}),
        timestamp,
        nonce: requestNonce,
        method: "GET",
        url: signedUrl,
      });
      try {
        const response = await fetchEnvelopeWithTimeout(fetchImpl, `${endpoint}${requestUrl}`, {
          method: "GET",
          headers: {
            client_id: options.accessId,
            sign,
            sign_method: "HMAC-SHA256",
            t: timestamp,
            nonce: requestNonce,
            ...(accessToken ? { access_token: accessToken } : {}),
          },
        }, requestTimeoutMs, signal);
        // A busy site (dozens of meters) can reach Tuya's request rate limit; wait it out with a longer backoff.
        if (response.status === 429 && attempt < TUYA_RATE_LIMIT_ATTEMPTS - 1) {
          await sleep(TUYA_RATE_LIMIT_BACKOFF_MS * (2 ** attempt));
          continue;
        }
        if (response.status >= 500 && attempt < 2) {
          await sleep(100 * (2 ** attempt));
          continue;
        }
        if (!response.ok) {
          throw new TuyaOpenApiError(`ENERGYIQ_TUYA_HTTP_ERROR:${response.status}`);
        }
        const envelope = response.envelope;
        if (!envelope) throw new Error("ENERGYIQ_TUYA_RESPONSE_INVALID");
        if (envelope.success !== true) {
          const code = displayUnknown(envelope.code);
          // Tuya explains the refusal in `msg` ("No permissions", "token invalid"…). Without it an
          // administrator only sees a number, so carry it through, trimmed and free of any payload.
          const detail = displayUnknown(envelope.msg).replace(/[^\x20-\x7e]/g, " ").trim().replace(/\s+/g, "_").slice(0, 120);
          throw new TuyaOpenApiError(`ENERGYIQ_TUYA_API_ERROR:${code || "unknown"}${detail ? `:${detail}` : ""}`, code);
        }
        return envelope;
      } catch (error) {
        lastError = error;
        if (
          error instanceof TuyaOpenApiError
          || (error instanceof Error && error.message === "ENERGYIQ_TUYA_REQUEST_ABORTED")
          || attempt >= 2
        ) throw error;
        await sleep(100 * (2 ** attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("ENERGYIQ_TUYA_REQUEST_FAILED");
  };

  const acquireToken = async (
    force = false,
    signal?: AbortSignal,
    rejectedToken?: string,
  ): Promise<string> => {
    if (token && token.expiresAt - now() > 60_000 && (!force || token.value !== rejectedToken)) {
      return token.value;
    }
    if (tokenRequest) return tokenRequest;
    const currentRequest = (async () => {
      const envelope = await signedGet("/v1.0/token", { grant_type: "1" }, undefined, signal);
      const result = requireRecord(envelope.result, "ENERGYIQ_TUYA_TOKEN_INVALID");
      const value = requireString(result.access_token, "ENERGYIQ_TUYA_TOKEN_INVALID");
      const expireSeconds = requirePositiveNumber(result.expire_time, "ENERGYIQ_TUYA_TOKEN_INVALID");
      token = { value, expiresAt: now() + expireSeconds * 1_000 };
      return value;
    })();
    tokenRequest = currentRequest;
    try {
      return await currentRequest;
    } finally {
      if (tokenRequest === currentRequest) tokenRequest = undefined;
    }
  };

  const businessGet = async (
    path: string,
    query: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    let rejectedToken: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const accessToken = await acquireToken(attempt > 0, signal, rejectedToken);
      try {
        return (await signedGet(path, query, accessToken, signal)).result;
      } catch (error) {
        if (attempt === 0 && error instanceof TuyaOpenApiError && isTokenError(error)) {
          if (token?.value === accessToken) token = undefined;
          rejectedToken = accessToken;
          continue;
        }
        throw error;
      }
    }
    throw new Error("ENERGYIQ_TUYA_TOKEN_REFRESH_FAILED");
  };

  // A device's model does not change while the server runs; the 15-minute live read would otherwise ask every time.
  const modelByDevice = new Map<string, TuyaModelEvidence>();
  const cachedModelEvidence = async (deviceId: string, signal?: AbortSignal): Promise<TuyaModelEvidence> => {
    const cached = modelByDevice.get(deviceId);
    if (cached) return cached;
    const evidence = await readModelEvidence(deviceId, signal);
    modelByDevice.set(deviceId, evidence);
    return evidence;
  };

  const readPropertyEvidence = async (deviceId: string, signal?: AbortSignal): Promise<TuyaDeviceProperties> =>
    (await readModelEvidence(deviceId, signal)).properties;

  /** The device's thing model: what the daily update imports, and where the live read finds its voltage. */
  const readModelEvidence = async (deviceId: string, signal?: AbortSignal): Promise<TuyaModelEvidence> => {
    const result = requireRecord(
      await businessGet(`/v2.0/cloud/thing/${encodeURIComponent(deviceId)}/model`, {}, signal),
      "ENERGYIQ_TUYA_MODEL_INVALID",
    );
    const modelText = requireString(result.model, "ENERGYIQ_TUYA_MODEL_INVALID");
    let model: unknown;
    try {
      model = JSON.parse(modelText) as unknown;
    } catch {
      throw new Error("ENERGYIQ_TUYA_MODEL_INVALID");
    }
    const energyCode = TUYA_ENERGY_CODES.find((code) => findObjectByCode(model, code));
    if (!energyCode) throw new Error(`ENERGYIQ_TUYA_PROPERTY_REQUIRED:${TUYA_ENERGY_CODES[0]}`);
    const totalForwardEnergy = findPropertyEvidence(model, energyCode);
    assertExpectedUnit(totalForwardEnergy, "kwh");
    // Power is evidence only. Single-phase meters report it in kW or W; three-phase meters often not at all.
    let currentPower: TuyaPropertyEvidence | undefined;
    try {
      currentPower = findObjectByCode(model, TUYA_POWER_CODE) ? findPropertyEvidence(model, TUYA_POWER_CODE) : undefined;
    } catch {
      currentPower = undefined;
    }
    const phaseCodes = TUYA_PHASE_CODES.filter((code) => findObjectByCode(model, code));
    return {
      properties: {
        totalForwardEnergy,
        ...(currentPower ? { currentPower } : {}),
        ...(phaseCodes.length > 0 ? { phaseCodes } : {}),
      },
      ...voltageSourceOf(model, phaseCodes),
    };
  };

  const readReportLogs = async (
    deviceId: string,
    energyCode: string,
    input: TuyaEnergySyncInput,
    signal?: AbortSignal,
  ): Promise<TuyaReportLog[]> => {
    const logs: TuyaReportLog[] = [];
    let lastRowKey: string | undefined;
    const seenRowKeys = new Set<string>();
    for (let page = 0; page < 1_000; page += 1) {
      const result = requireRecord(await businessGet(
        `/v2.0/cloud/thing/${encodeURIComponent(deviceId)}/report-logs`,
        {
          // Only the cumulative energy: power changes report every few seconds, which multiplied a sync's pages and
          // memory many times over for readings nothing imports.
          codes: energyCode,
          end_time: String(input.endTime),
          ...(lastRowKey ? { last_row_key: lastRowKey } : {}),
          size: "99",
          start_time: String(input.startTime),
        },
        signal,
      ), "ENERGYIQ_TUYA_REPORT_LOGS_INVALID");
      const pageLogs = Array.isArray(result.logs) ? result.logs : [];
      for (const value of pageLogs) logs.push(parseReportLog(value));
      if (result.has_more !== true) return logs;
      const nextRowKey = requireString(result.last_row_key, "ENERGYIQ_TUYA_REPORT_LOGS_INVALID");
      if (seenRowKeys.has(nextRowKey)) throw new Error("ENERGYIQ_TUYA_PAGINATION_STALLED");
      seenRowKeys.add(nextRowKey);
      lastRowKey = nextRowKey;
    }
    throw new Error("ENERGYIQ_TUYA_PAGINATION_LIMIT");
  };

  const listProjectDevices = async (signal?: AbortSignal): Promise<TuyaDeviceSummary[]> => {
    const devices: TuyaDeviceSummary[] = [];
    let lastId: string | undefined;
    for (let page = 0; page < TUYA_DEVICE_LIST_MAX_PAGES; page += 1) {
      const result = await businessGet("/v2.0/cloud/thing/device", {
        ...(lastId ? { last_id: lastId } : {}),
        page_size: String(TUYA_DEVICE_LIST_PAGE_SIZE),
      }, signal);
      const rows = Array.isArray(result) ? result : [];
      for (const row of rows) {
        const device = parseDeviceSummary(row);
        if (device) devices.push(device);
      }
      const last: unknown = rows.at(-1);
      const nextId = isRecord(last) ? last.id : undefined;
      if (rows.length < TUYA_DEVICE_LIST_PAGE_SIZE || typeof nextId !== "string" || nextId === lastId) return devices;
      lastId = nextId;
    }
    return devices;
  };

  const listLinkedAppDevices = async (signal?: AbortSignal): Promise<TuyaDeviceSummary[]> => {
    const devices: TuyaDeviceSummary[] = [];
    let lastRowKey: string | undefined;
    for (let page = 0; page < TUYA_DEVICE_LIST_MAX_PAGES; page += 1) {
      const result = requireRecord(await businessGet("/v1.0/iot-01/associated-users/devices", {
        ...(lastRowKey ? { last_row_key: lastRowKey } : {}),
        size: "100",
      }, signal), "ENERGYIQ_TUYA_DEVICE_LIST_INVALID");
      for (const row of Array.isArray(result.devices) ? result.devices : []) {
        const device = parseDeviceSummary(row);
        if (device) devices.push(device);
      }
      if (result.has_more !== true || typeof result.last_row_key !== "string" || result.last_row_key === lastRowKey) {
        return devices;
      }
      lastRowKey = result.last_row_key;
    }
    return devices;
  };

  return {
    async readLatestEnergy(input) {
      if (input.devices.length > TUYA_MAX_SYNC_DEVICES) throw new Error("ENERGYIQ_TUYA_DEVICES_INVALID");
      return mapWithConcurrency(input.devices, 4, async (binding): Promise<TuyaLatestEnergyReading> => {
        if (input.signal?.aborted) throw new Error("ENERGYIQ_TUYA_REQUEST_ABORTED");
        try {
          const evidence = await cachedModelEvidence(binding.deviceId, input.signal);
          const energy = evidence.properties.totalForwardEnergy;
          const shadow = (codes: string[]) => businessGet(`/v2.0/cloud/thing/${encodeURIComponent(binding.deviceId)}/shadow/properties`, { codes: codes.join(",") }, input.signal);
          // The voltage comes with the energy in the same request: no extra call to Tuya. Should Tuya refuse the
          // voltage codes for a device, its energy is asked for alone, then and from then on: the energy comes first.
          let answer: unknown;
          if (evidence.voltage) {
            try {
              answer = await shadow([energy.code, ...evidence.voltage.codes]);
            } catch (error) {
              if (refusesAccount(error)) throw error;
              delete evidence.voltage;
              answer = await shadow([energy.code]);
            }
          } else {
            answer = await shadow([energy.code]);
          }
          const result = requireRecord(answer, "ENERGYIQ_TUYA_SHADOW_INVALID");
          const properties = (Array.isArray(result.properties) ? result.properties : [])
            .filter((candidate): candidate is Record<string, unknown> => isRecord(candidate));
          const property = properties.find((candidate) => candidate.code === energy.code);
          const raw = property ? Number(property.value) : Number.NaN;
          if (!Number.isFinite(raw) || raw < 0) return { sourceLabel: binding.sourceLabel, error: "ENERGYIQ_TUYA_SHADOW_VALUE_MISSING" };
          const time = Number(property?.time);
          const voltage = evidence.voltage ? readShadowVoltage(evidence.voltage, properties) : undefined;
          return {
            sourceLabel: binding.sourceLabel,
            energyKwh: raw / (10 ** energy.scale),
            ...(Number.isSafeInteger(time) && time > 0 ? { reportedAt: new Date(time).toISOString() } : {}),
            ...(voltage ? { voltage } : {}),
          };
        } catch (error) {
          // One unreadable meter must not hide the rest of the site; a refused account still fails the whole read.
          if (refusesAccount(error)) throw error;
          return { sourceLabel: binding.sourceLabel, error: error instanceof Error ? error.message.slice(0, 160) : "ENERGYIQ_TUYA_REQUEST_FAILED" };
        }
      });
    },
    async listDevices(input) {
      // Cloud projects list their devices through IoT Core; projects that only link a Smart Life app account
      // answer the associated-users list instead. Try the first, and fall back only when Tuya refuses it.
      try {
        return uniqueDevices(await listProjectDevices(input?.signal));
      } catch (error) {
        if (!(error instanceof TuyaOpenApiError) || isTokenError(error)) throw error;
        try {
          return uniqueDevices(await listLinkedAppDevices(input?.signal));
        } catch {
          throw error;
        }
      }
    },
    async listSubDevices(gatewayId, signal) {
      if (!/^[A-Za-z0-9]{8,64}$/u.test(gatewayId)) throw new Error("ENERGYIQ_TUYA_DEVICE_ID_INVALID");
      const result = await businessGet(`/v1.0/devices/${encodeURIComponent(gatewayId)}/sub-devices`, {}, signal);
      // Tuya documents the result as the list of sub-devices; anything else is read as none rather than guessed at.
      return [...new Set((Array.isArray(result) ? result : [])
        .flatMap((row) => (isRecord(row) && typeof row.id === "string" && /^[A-Za-z0-9]{8,64}$/u.test(row.id) ? [row.id] : [])))];
    },
    async checkEnergyDevice(deviceId, signal) {
      if (!/^[A-Za-z0-9]{8,64}$/u.test(deviceId)) return { ok: false, reason: "ENERGYIQ_TUYA_DEVICE_ID_INVALID" };
      try {
        const properties = await readPropertyEvidence(deviceId, signal);
        return { ok: true, phases: properties.phaseCodes && properties.phaseCodes.length > 1 ? 3 : 1 };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.startsWith("ENERGYIQ_TUYA_PROPERTY_") || message === "ENERGYIQ_TUYA_MODEL_INVALID") {
          return { ok: false, reason: message };
        }
        throw error;
      }
    },
    async syncEnergyReadings(input) {
      validateSyncInput(input);
      const controller = new AbortController();
      const abortFromCaller = (): void => controller.abort();
      input.signal?.addEventListener("abort", abortFromCaller, { once: true });
      if (input.signal?.aborted) controller.abort();
      let devices: TuyaReportLogArtifact["devices"];
      try {
        devices = await mapWithConcurrency(input.devices, 4, async (binding) => {
          try {
            const properties = await readPropertyEvidence(binding.deviceId, controller.signal);
            const logs = await readReportLogs(binding.deviceId, properties.totalForwardEnergy.code, input, controller.signal);
            return {
              sourceLabel: binding.sourceLabel,
              properties,
              logs: logs.sort((left, right) => left.eventTime - right.eventTime || left.code.localeCompare(right.code)),
            };
          } catch (error) {
            controller.abort();
            throw error;
          }
        });
      } finally {
        input.signal?.removeEventListener("abort", abortFromCaller);
      }
      return {
        schemaVersion: TUYA_REPORT_LOG_ARTIFACT_VERSION,
        provider: "tuya",
        region: "sg",
        endpoint: TUYA_SINGAPORE_ENDPOINT,
        createdAt: new Date(now()).toISOString(),
        request: {
          startTime: input.startTime,
          endTime: input.endTime,
          codes: [...new Set(devices.map((device) => device.properties.totalForwardEnergy.code))].sort(),
          deviceCount: input.devices.length,
        },
        devices,
      };
    },
  };
};

const TUYA_DEVICE_LIST_PAGE_SIZE = 20;
/** Attempts for a request Tuya rate-limits (HTTP 429), waiting 1 s, 2 s, 4 s and 8 s in between. */
const TUYA_RATE_LIMIT_ATTEMPTS = 5;
const TUYA_RATE_LIMIT_BACKOFF_MS = 1_000;
/** 50 pages of 20 is a thousand devices: far beyond one site, small enough to answer within a request. */
const TUYA_DEVICE_LIST_MAX_PAGES = 50;

/** Only the fields an administrator needs to recognise a device; Tuya also returns its LAN key, which stays here. */
/**
 * The names (never the values) of the fields each listed device came with, kept beside the summary rather than in it,
 * so they stay on the server: a copy of the summary does not carry them. Only for a log line that shows which fields
 * Tuya's device list gives, such as whether it names a meter's gateway.
 */
const deviceFieldNames = new WeakMap<object, readonly string[]>();

/** The field names Tuya's device list gave for this device, if it came from the list. */
export const tuyaDeviceFieldNames = (device: object): readonly string[] | undefined => deviceFieldNames.get(device);

const parseDeviceSummary = (value: unknown): TuyaDeviceSummary | undefined => {
  if (!isRecord(value) || typeof value.id !== "string" || !/^[A-Za-z0-9]{8,64}$/u.test(value.id)) return undefined;
  const text = (candidate: unknown): string | undefined =>
    typeof candidate === "string" && candidate.trim() ? candidate.trim().slice(0, 120) : undefined;
  const name = text(value.customName) ?? text(value.name) ?? value.id;
  const productName = text(value.productName) ?? text(value.product_name);
  const category = text(value.category);
  const online = value.isOnline ?? value.online ?? value.is_online;
  const gatewayId = value.gateway_id ?? value.gatewayId;
  const summary: TuyaDeviceSummary = {
    id: value.id,
    name,
    ...(productName ? { productName } : {}),
    ...(category ? { category } : {}),
    online: online === true,
    ...(typeof value.sub === "boolean" ? { sub: value.sub } : {}),
    ...(typeof gatewayId === "string" && gatewayId !== value.id && /^[A-Za-z0-9]{8,64}$/u.test(gatewayId) ? { gatewayId } : {}),
  };
  deviceFieldNames.set(summary, Object.keys(value).filter((key) => /^[A-Za-z0-9_]{1,40}$/u.test(key)).slice(0, 60));
  return summary;
};

/** An answer every other device of the account would get too (signed out, blocked, refused), or the caller stopping. */
const refusesAccount = (error: unknown): boolean =>
  (error instanceof TuyaOpenApiError && (isTokenError(error) || /:1114\b|:1004\b|:1106\b/u.test(error.message)))
  || (error instanceof Error && error.message === "ENERGYIQ_TUYA_REQUEST_ABORTED");

/** What a device's model says, kept per device by the live read. */
type TuyaModelEvidence = {
  properties: TuyaDeviceProperties;
  /** Where the device's voltage is, when its model has one. */
  voltage?: TuyaVoltageSource;
};

type TuyaVoltageSource =
  | { kind: "single"; codes: [typeof TUYA_VOLTAGE_CODE]; scale: number }
  | { kind: "phases"; codes: string[] };

/**
 * A three-phase meter's voltage is in its phase values; a single-phase device with `cur_voltage` reads that (decoded by
 * its model's own scale), and one with only `phase_a` reads phase A. A model with neither has no voltage to read.
 */
const voltageSourceOf = (model: unknown, phaseCodes: readonly string[]): { voltage?: TuyaVoltageSource } => {
  if (phaseCodes.length <= 1 && findObjectByCode(model, TUYA_VOLTAGE_CODE)) {
    try {
      const evidence = findPropertyEvidence(model, TUYA_VOLTAGE_CODE);
      if (normaliseTuyaUnit(evidence.unit) === "v") return { voltage: { kind: "single", codes: [TUYA_VOLTAGE_CODE], scale: evidence.scale } };
    } catch {
      // A voltage the model does not describe in volts is not read.
    }
  }
  return phaseCodes.length ? { voltage: { kind: "phases", codes: [...phaseCodes] } } : {};
};

/** The voltage in a shadow response, per phase; undefined when no phase could be read. */
const readShadowVoltage = (source: TuyaVoltageSource, properties: ReadonlyArray<Record<string, unknown>>): TuyaVoltageReading | undefined => {
  const byCode = new Map(properties.map((property) => [property.code, property]));
  const phases = source.codes.map((code) => {
    const property = byCode.get(code);
    if (!property) return null;
    if (source.kind === "single") {
      const raw = typeof property.value === "number" ? property.value : typeof property.value === "string" && property.value.trim() ? Number(property.value) : Number.NaN;
      return plausibleVolts(raw / (10 ** source.scale));
    }
    return parsePhaseVoltage(property.value);
  });
  if (phases.every((value) => value === null)) return undefined;
  const times = source.codes.map((code) => Number(byCode.get(code)?.time)).filter((time) => Number.isSafeInteger(time) && time > 0);
  return {
    // A three-phase meter always gives three entries, so phase B stays phase B when phase A is missing.
    phases: source.kind === "phases" && source.codes.length === 3 ? phases : phases.slice(0, 1),
    ...(times.length ? { reportedAt: new Date(Math.max(...times)).toISOString() } : {}),
  };
};

/**
 * The voltage in one phase value (phase_a, phase_b or phase_c), in the two forms Tuya publishes for it:
 * - the cloud's standard status: JSON such as {"voltage":217.6,"electricCurrent":1.000,"power":10.000}, voltage in volts;
 * - the device's raw data point: 8 bytes, Base64 in the cloud, voltage in the first 2 (big-endian, tenths of a volt),
 *   then current (3 bytes) and power (3 bytes). Tuya's own example, 08 80 00 03 E8 00 27 10, is 217.6 V.
 * Any other shape or length is not guessed at: the phase is left unread.
 */
export const parsePhaseVoltage = (value: unknown): number | null => {
  const fromJson = (record: Record<string, unknown>): number | null =>
    typeof record.voltage === "number" ? plausibleVolts(record.voltage) : typeof record.voltage === "string" && record.voltage.trim() ? plausibleVolts(Number(record.voltage)) : null;
  if (isRecord(value)) return fromJson(value);
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      return isRecord(parsed) ? fromJson(parsed) : null;
    } catch {
      return null;
    }
  }
  if (!/^[A-Za-z0-9+/]{11}=$/u.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== 8) return null;
  return plausibleVolts(((bytes[0]! << 8) | bytes[1]!) / 10);
};

const plausibleVolts = (value: number): number | null =>
  Number.isFinite(value) && value >= 0 && value <= TUYA_MAX_VOLTS ? Math.round(value * 10) / 10 : null;

const uniqueDevices = (devices: TuyaDeviceSummary[]): TuyaDeviceSummary[] => {
  const seen = new Set<string>();
  return devices.filter((device) => !seen.has(device.id) && Boolean(seen.add(device.id)));
};

export const canonicalTuyaUrl = (path: string, query: Record<string, string>): string => {
  const entries = Object.entries(query).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return path;
  return `${path}?${entries.map(([key, value]) => `${key}=${value}`).join("&")}`;
};

const encodedTuyaUrl = (path: string, query: Record<string, string>): string => {
  const entries = Object.entries(query).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return path;
  return `${path}?${entries.map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`).join("&")}`;
};

const rfc3986 = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, (character) =>
  `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

export const signTuyaRequest = (input: {
  accessId: string;
  accessSecret: string;
  accessToken?: string;
  timestamp: string;
  nonce: string;
  method: "GET";
  url: string;
}): string => {
  const contentSha256 = createHash("sha256").update("").digest("hex");
  if (contentSha256 !== EMPTY_BODY_SHA256) throw new Error("ENERGYIQ_TUYA_SHA256_INVARIANT_FAILED");
  const stringToSign = `${input.method}\n${contentSha256}\n\n${input.url}`;
  const source = `${input.accessId}${input.accessToken ?? ""}${input.timestamp}${input.nonce}${stringToSign}`;
  return createHmac("sha256", input.accessSecret).update(source).digest("hex").toUpperCase();
};

const parseReportLog = (value: unknown): TuyaReportLog => {
  const record = requireRecord(value, "ENERGYIQ_TUYA_REPORT_LOGS_INVALID");
  const code = requireString(record.code, "ENERGYIQ_TUYA_REPORT_LOGS_INVALID");
  const eventTime = requirePositiveNumber(record.event_time, "ENERGYIQ_TUYA_REPORT_LOGS_INVALID");
  return { code, eventTime, value: record.value };
};

const findPropertyEvidence = (
  model: unknown,
  code: string,
): TuyaPropertyEvidence => {
  const match = findObjectByCode(model, code);
  if (!match) throw new Error(`ENERGYIQ_TUYA_PROPERTY_REQUIRED:${code}`);
  const typeSpec = isRecord(match.typeSpec) ? match.typeSpec : isRecord(match.type_spec) ? match.type_spec : match;
  const scale = requireNonNegativeInteger(typeSpec.scale, `ENERGYIQ_TUYA_PROPERTY_SCALE_INVALID:${code}`);
  const unit = requireString(typeSpec.unit, `ENERGYIQ_TUYA_PROPERTY_UNIT_INVALID:${code}`);
  return {
    code,
    ...(typeof match.name === "string" && match.name.trim() ? { name: match.name.trim() } : {}),
    ...(typeof typeSpec.type === "string" && typeSpec.type.trim() ? { type: typeSpec.type.trim() } : {}),
    scale,
    unit,
  };
};

const findObjectByCode = (value: unknown, code: string): Record<string, unknown> | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findObjectByCode(item, code);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.code === code) return value;
  for (const child of Object.values(value)) {
    const found = findObjectByCode(child, code);
    if (found) return found;
  }
  return undefined;
};

/** "kWh", "kw.h", "kW·h" and "kW*h" are all the same unit; compare without separators or case. */
export const normaliseTuyaUnit = (unit: string): string =>
  unit.trim().toLocaleLowerCase().replace(/[\s.·*•]/gu, "");

const assertExpectedUnit = (property: TuyaPropertyEvidence, expected: string): void => {
  if (normaliseTuyaUnit(property.unit) !== expected) {
    throw new Error(`ENERGYIQ_TUYA_PROPERTY_UNIT_INVALID:${property.code}:${property.unit}`);
  }
};

const validateSyncInput = (input: TuyaEnergySyncInput): void => {
  if (!Number.isSafeInteger(input.startTime) || !Number.isSafeInteger(input.endTime)
    || input.startTime <= 0 || input.endTime <= input.startTime) {
    throw new Error("ENERGYIQ_TUYA_TIME_WINDOW_INVALID");
  }
  if (input.devices.length === 0 || input.devices.length > TUYA_MAX_SYNC_DEVICES) {
    throw new Error("ENERGYIQ_TUYA_DEVICES_INVALID");
  }
  const deviceIds = new Set<string>();
  const labels = new Set<string>();
  for (const binding of input.devices) {
    if (!/^[A-Za-z0-9]{8,64}$/u.test(binding.deviceId)) throw new Error("ENERGYIQ_TUYA_DEVICE_ID_INVALID");
    if (!binding.sourceLabel.trim()) throw new Error("ENERGYIQ_TUYA_SOURCE_LABEL_REQUIRED");
    if (deviceIds.has(binding.deviceId) || labels.has(binding.sourceLabel.trim())) {
      throw new Error("ENERGYIQ_TUYA_DEVICE_BINDING_DUPLICATE");
    }
    deviceIds.add(binding.deviceId);
    labels.add(binding.sourceLabel.trim());
  }
};

const isTokenError = (error: TuyaOpenApiError): boolean => {
  const code = error.tuyaCode?.toLocaleLowerCase() ?? "";
  const message = error.message.toLocaleLowerCase();
  return code === "1010" || code === "1011" || code.includes("token") || message.includes("token");
};

const fetchEnvelopeWithTimeout = async (
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<{ status: number; ok: boolean; envelope?: TuyaEnvelope }> => {
  if (externalSignal?.aborted) throw new Error("ENERGYIQ_TUYA_REQUEST_ABORTED");
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = (): void => controller.abort();
  externalSignal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, ok: false };
    }
    return {
      status: response.status,
      ok: true,
      envelope: await response.json() as TuyaEnvelope,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(timedOut ? "ENERGYIQ_TUYA_REQUEST_TIMEOUT" : "ENERGYIQ_TUYA_REQUEST_ABORTED");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", abortFromCaller);
  }
};

const mapWithConcurrency = async <T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (nextIndex < values.length && firstError === undefined) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await mapper(values[index]!);
      } catch (error) {
        firstError ??= error;
      }
    }
  });
  await Promise.allSettled(workers);
  if (firstError !== undefined) throw firstError;
  return results;
};

const requireRecord = (value: unknown, code: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(code);
  return value;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireString = (value: unknown, code: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(code);
  return value.trim();
};

const requirePositiveNumber = (value: unknown, code: string): number => {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(code);
  return parsed;
};

const requireNonNegativeInteger = (value: unknown, code: string): number => {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 12) throw new Error(code);
  return parsed;
};

const displayUnknown = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";
