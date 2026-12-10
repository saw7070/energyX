import { describe, expect, it, vi } from "vitest";

import {
  canonicalTuyaUrl,
  createTuyaOpenApiClient,
  parsePhaseVoltage,
  signTuyaRequest,
  tuyaDeviceFieldNames,
} from "./tuya-openapi-client.js";

describe("Tuya OpenAPI Source Adapter", () => {
  it("canonicalizes and signs the exact path and sorted query", () => {
    const url = canonicalTuyaUrl("/v2.0/test", { z: "2", a: "1" });
    expect(url).toBe("/v2.0/test?a=1&z=2");
    expect(canonicalTuyaUrl("/v2.0/test", { codes: "cur_power,total_forward_energy" }))
      .toBe("/v2.0/test?codes=cur_power,total_forward_energy");
    expect(signTuyaRequest({
      accessId: "client",
      accessSecret: "secret",
      accessToken: "token",
      timestamp: "1710000000000",
      nonce: "nonce",
      method: "GET",
      url,
    })).toBe("81C272336EA4A038D21C79CC3B812ABC1E1F2A0C116156D44781F4D358F8E591");
  });

  it("gets one token, validates the thing model, and follows report-log pagination without leaking credentials", async () => {
    const requested: Array<{ url: string; headers: Headers }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requested.push({ url, headers: new Headers(init?.headers) });
      if (url.includes("/v1.0/token")) {
        return json({ success: true, result: { access_token: "short-lived-token", expire_time: 7_200 } });
      }
      if (url.includes("/model")) {
        return json({
          success: true,
          result: {
            model: JSON.stringify({ services: [{ properties: [
              { code: "total_forward_energy", name: "Cumulative energy", typeSpec: { type: "value", scale: 2, unit: "kw.h" } },
              { code: "cur_power", name: "Power", typeSpec: { type: "value", scale: 3, unit: "kW" } },
            ] }] }),
          },
        });
      }
      if (url.includes("last_row_key=next-page")) {
        return json({ success: true, result: {
          logs: [{ code: "total_forward_energy", event_time: 1_710_000_900_000, value: 83046 }],
          has_more: false,
        } });
      }
      return json({ success: true, result: {
        logs: [
          { code: "total_forward_energy", event_time: 1_710_000_000_000, value: 83036 },
          { code: "cur_power", event_time: 1_710_000_000_000, value: 332 },
        ],
        has_more: true,
        last_row_key: "next-page",
      } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "never-persist-this-secret",
      fetch: fetchMock,
      now: () => 1_710_001_000_000,
      nonce: () => "fixed-nonce",
      sleep: async () => undefined,
    });

    const artifact = await client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Panel A Total" }],
    });

    expect(requested.filter((item) => item.url.includes("/v1.0/token"))).toHaveLength(1);
    expect(requested.some((item) => item.url.includes(
      "codes=total_forward_energy&end_time=1710001000000&size=99&start_time=1710000000000",
    ))).toBe(true);
    const firstReportRequest = requested.find((item) => item.url.includes("/report-logs?")
      && !item.url.includes("last_row_key="))!;
    expect(firstReportRequest.headers.get("sign")).toBe(signTuyaRequest({
      accessId: "client-id",
      accessSecret: "never-persist-this-secret",
      accessToken: "short-lived-token",
      timestamp: "1710001000000",
      nonce: "fixed-nonce",
      method: "GET",
      url: "/v2.0/cloud/thing/exampledevice001/report-logs?codes=total_forward_energy&end_time=1710001000000&size=99&start_time=1710000000000",
    }));
    expect(requested.slice(1).every((item) => item.headers.get("access_token") === "short-lived-token")).toBe(true);
    expect(artifact.devices[0]).toMatchObject({
      sourceLabel: "Panel A Total",
      properties: {
        totalForwardEnergy: { scale: 2, unit: "kw.h" },
        currentPower: { scale: 3, unit: "kW" },
      },
      logs: [
        { code: "cur_power", value: 332 },
        { code: "total_forward_energy", value: 83036 },
        { code: "total_forward_energy", value: 83046 },
      ],
    });
    const persisted = JSON.stringify(artifact);
    expect(persisted).not.toContain("exampledevice001");
    expect(persisted).not.toContain("never-persist-this-secret");
    expect(persisted).not.toContain("short-lived-token");
    expect(persisted).not.toContain("fixed-nonce");
  });

  it("retries 429 and 5xx responses before succeeding", async () => {
    let tokenAttempts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) {
        tokenAttempts += 1;
        if (tokenAttempts === 1) return json({}, 429);
        if (tokenAttempts === 2) return json({}, 503);
        return json({ success: true, result: { access_token: "token", expire_time: 7_200 } });
      }
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kw.h" } },
          { code: "cur_power", typeSpec: { scale: 3, unit: "kW" } },
        ] }) } });
      }
      return json({ success: true, result: { logs: [], has_more: false } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
    })).resolves.toMatchObject({ request: { deviceCount: 1 } });
    expect(tokenAttempts).toBe(3);
  });

  it("refreshes an expired access token once and retries the failed business request", async () => {
    let tokenRequests = 0;
    let reportRequests = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/token")) {
        tokenRequests += 1;
        return json({
          success: true,
          result: { access_token: `token-${tokenRequests}`, expire_time: 7_200 },
        });
      }
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kw.h" } },
          { code: "cur_power", typeSpec: { scale: 3, unit: "kW" } },
        ] }) } });
      }
      reportRequests += 1;
      if (reportRequests === 1) {
        expect(new Headers(init?.headers).get("access_token")).toBe("token-1");
        return json({ success: false, code: "1010", msg: "token invalid" });
      }
      expect(new Headers(init?.headers).get("access_token")).toBe("token-2");
      return json({ success: true, result: { logs: [], has_more: false } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
    })).resolves.toMatchObject({ request: { deviceCount: 1 } });
    expect(tokenRequests).toBe(2);
    expect(reportRequests).toBe(2);
  });

  it("keeps Tuya's own explanation in the error, so a refusal is not just a number", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      // What a project with an IP allowlist actually returns.
      return json({ success: false, code: "1114", msg: "your ip(203.0.113.9) don't have access to this API" });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    // One token, no spaces: every layer that keeps the first word of an error keeps the whole reason.
    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
    })).rejects.toThrow("ENERGYIQ_TUYA_API_ERROR:1114:your_ip(203.0.113.9)_don't_have_access_to_this_API");
  });

  it("coalesces concurrent token refreshes across multiple device requests", async () => {
    let tokenRequests = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/token")) {
        tokenRequests += 1;
        return json({
          success: true,
          result: { access_token: `token-${tokenRequests}`, expire_time: 7_200 },
        });
      }
      const accessToken = new Headers(init?.headers).get("access_token");
      if (accessToken === "token-1") {
        return json({ success: false, code: "1010", msg: "token invalid" });
      }
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kw.h" } },
          { code: "cur_power", typeSpec: { scale: 3, unit: "kW" } },
        ] }) } });
      }
      return json({ success: true, result: { logs: [], has_more: false } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [
        { deviceId: "exampledevice001", sourceLabel: "Meter 01" },
        { deviceId: "exampledevice002", sourceLabel: "Meter 02" },
      ],
    })).resolves.toMatchObject({ request: { deviceCount: 2 } });
    expect(tokenRequests).toBe(2);
  });

  it("aborts and drains sibling device requests after the first device fails", async () => {
    let abortedRequests = 0;
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/token")) {
        return json({ success: true, result: { access_token: "token", expire_time: 7_200 } });
      }
      if (url.includes("exampledevice001/model")) {
        return json({ success: false, code: "provider-failure", msg: "failed" });
      }
      return await new Promise<Response>((resolve, reject) => {
        const timeout = setTimeout(() => resolve(json({ success: true, result: url.includes("/model")
          ? { model: JSON.stringify({ properties: [
            { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kw.h" } },
            { code: "cur_power", typeSpec: { scale: 3, unit: "kW" } },
          ] }) }
          : { logs: [], has_more: false } })), 100);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timeout);
          abortedRequests += 1;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: Array.from({ length: 6 }, (_, index) => ({
        deviceId: `exampledevice${String(index + 1).padStart(3, "0")}`,
        sourceLabel: `Meter ${index + 1}`,
      })),
    })).rejects.toThrow("ENERGYIQ_TUYA_API_ERROR:provider-failure");
    expect(abortedRequests).toBeGreaterThan(0);
    expect(requestedUrls.some((url) => url.includes("exampledevice005"))).toBe(false);
    expect(requestedUrls.some((url) => url.includes("exampledevice006"))).toBe(false);
  });

  it("fails closed when Tuya pagination repeats the same cursor", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) {
        return json({ success: true, result: { access_token: "token", expire_time: 7_200 } });
      }
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kw.h" } },
          { code: "cur_power", typeSpec: { scale: 3, unit: "kW" } },
        ] }) } });
      }
      return json({ success: true, result: {
        logs: [],
        has_more: true,
        last_row_key: "stalled-cursor",
      } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
    })).rejects.toThrow("ENERGYIQ_TUYA_PAGINATION_STALLED");
  });

  it("recovers a request timeout with a bounded retry", async () => {
    let tokens = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/token")) {
        tokens += 1;
        if (tokens === 1) return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
        return json({ success: true, result: { access_token: "token", expire_time: 7200 } });
      }
      if (String(input).includes("/model")) return json({ success: true, result: { model: JSON.stringify({ properties: [
        { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kw.h" } },
        { code: "cur_power", typeSpec: { scale: 3, unit: "kW" } },
      ] }) } });
      return json({ success: true, result: { logs: [], has_more: false } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "id", accessSecret: "secret", fetch: fetchMock, requestTimeoutMs: 5, sleep: async () => undefined });
    await expect(client.syncEnergyReadings({ startTime: 1_710_000_000_000, endTime: 1_710_001_000_000, devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter" }] })).resolves.toMatchObject({ devices: [{ sourceLabel: "Meter", logs: [] }] });
    expect(tokens).toBe(2);
  });

  it("does not retry when the caller stops during retry backoff", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => { throw new TypeError("network unavailable"); }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "id", accessSecret: "secret", fetch: fetchMock, sleep: async () => { controller.abort(); } });
    await expect(client.syncEnergyReadings({ startTime: 1_710_000_000_000, endTime: 1_710_001_000_000, signal: controller.signal, devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter" }] })).rejects.toThrow("ENERGYIQ_TUYA_REQUEST_ABORTED");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("aborts a hung request at the bounded timeout without retrying forever", async () => {
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    })) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      requestTimeoutMs: 5,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
    })).rejects.toThrow("ENERGYIQ_TUYA_REQUEST_TIMEOUT");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the same timeout active while a successful response body is still streaming", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => ({
      ok: true,
      status: 200,
      body: null,
      json: () => new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }),
    }) as unknown as Response) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      requestTimeoutMs: 5,
      sleep: async () => undefined,
    });

    await expect(client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "exampledevice001", sourceLabel: "Meter 01" }],
    })).rejects.toThrow("ENERGYIQ_TUYA_REQUEST_TIMEOUT");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("lists the project's devices page by page and keeps their LAN keys on the server", async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({
      id: `listdevice${String(from + index).padStart(4, "0")}`,
      name: `Device ${from + index}`,
      customName: index === 0 ? `Panel ${from + index}` : "",
      productName: "Energy meter",
      category: "zndb",
      isOnline: index % 2 === 0,
      localKey: "never-leaves-the-server",
    }));
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      requested.push(url);
      return json({ success: true, result: url.includes("last_id=listdevice0019") ? page(20, 3) : page(0, 20) });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    const devices = await client.listDevices();

    expect(devices).toHaveLength(23);
    expect(devices[0]).toEqual({ id: "listdevice0000", name: "Panel 0", productName: "Energy meter", category: "zndb", online: true });
    expect(devices[1]).toMatchObject({ name: "Device 1", online: false });
    expect(JSON.stringify(devices)).not.toContain("never-leaves-the-server");
    expect(requested).toHaveLength(2);
    expect(requested[0]).toContain("/v2.0/cloud/thing/device?page_size=20");
  });

  it("falls back to the linked app account's devices when the project list is refused", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      if (url.includes("/v2.0/cloud/thing/device")) return json({ success: false, code: "28841105", msg: "No permissions" });
      return json({ success: true, result: { devices: [{ id: "appdevice0001", name: "Incoming", product_name: "Meter", online: true }], has_more: false } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    expect(await client.listDevices()).toEqual([{ id: "appdevice0001", name: "Incoming", productName: "Meter", online: true }]);
  });

  it("reads a three-phase meter that names its energy forward_energy_total and reports no power", async () => {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "forward_energy_total", typeSpec: { type: "value", scale: 2, unit: "kW·h" } },
          { code: "phase_a", typeSpec: { type: "raw" } },
          { code: "phase_b", typeSpec: { type: "raw" } },
          { code: "phase_c", typeSpec: { type: "raw" } },
        ] }) } });
      }
      return json({ success: true, result: {
        logs: [{ code: "forward_energy_total", event_time: 1_710_000_000_000, value: 120050 }],
        has_more: false,
      } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    const artifact = await client.syncEnergyReadings({
      startTime: 1_710_000_000_000,
      endTime: 1_710_001_000_000,
      devices: [{ deviceId: "threephase001", sourceLabel: "AHU 8B" }],
    });

    expect(requested.some((url) => url.includes("/report-logs?codes=forward_energy_total&"))).toBe(true);
    expect(artifact.request.codes).toEqual(["forward_energy_total"]);
    expect(artifact.devices[0]).toEqual({
      sourceLabel: "AHU 8B",
      properties: {
        totalForwardEnergy: { code: "forward_energy_total", type: "value", scale: 2, unit: "kW·h" },
        phaseCodes: ["phase_a", "phase_b", "phase_c"],
      },
      logs: [{ code: "forward_energy_total", eventTime: 1_710_000_000_000, value: 120050 }],
    });
    expect(await client.checkEnergyDevice("threephase001")).toEqual({ ok: true, phases: 3 });
  });

  it("waits out Tuya's rate limit with a longer backoff before giving up", async () => {
    const waits: number[] = [];
    let tokenAttempts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) {
        tokenAttempts += 1;
        return tokenAttempts <= 4 ? json({}, 429) : json({ success: true, result: { access_token: "token", expire_time: 7_200 } });
      }
      return json({ success: true, result: { model: JSON.stringify({ properties: [
        { code: "total_forward_energy", typeSpec: { scale: 2, unit: "kWh" } },
      ] }) } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({
      accessId: "client-id",
      accessSecret: "secret",
      fetch: fetchMock,
      sleep: async (milliseconds) => { waits.push(milliseconds); },
    });

    expect(await client.checkEnergyDevice("exampledevice001")).toEqual({ ok: true, phases: 1 });
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it("reads each device's current energy once per model and keeps going past one unreadable meter", async () => {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      if (url.includes("brokenmeter1/model")) return json({ success: false, code: "2001", msg: "device is offline" });
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "forward_energy_total", typeSpec: { scale: 2, unit: "kW·h" } },
        ] }) } });
      }
      return json({ success: true, result: { properties: [
        { code: "forward_energy_total", value: 120050, time: 1_710_000_900_000 },
      ] } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });
    const devices = [
      { deviceId: "threephase001", sourceLabel: "AHU 8B" },
      { deviceId: "brokenmeter1", sourceLabel: "AHU 9" },
    ];

    const first = await client.readLatestEnergy({ devices });
    await client.readLatestEnergy({ devices });

    expect(first).toEqual([
      { sourceLabel: "AHU 8B", energyKwh: 1200.5, reportedAt: "2024-03-09T16:15:00.000Z" },
      { sourceLabel: "AHU 9", error: expect.stringContaining("ENERGYIQ_TUYA_API_ERROR:2001") },
    ]);
    expect(requested.filter((url) => url.includes("threephase001/model"))).toHaveLength(1);
    expect(requested.some((url) => url.includes("/v2.0/cloud/thing/threephase001/shadow/properties?codes=forward_energy_total"))).toBe(true);
  });

  it("says when a device does not report cumulative energy", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      return json({ success: true, result: { model: JSON.stringify({ properties: [{ code: "switch_1" }] }) } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    expect(await client.checkEnergyDevice("plainswitch001")).toEqual({
      ok: false,
      reason: "ENERGYIQ_TUYA_PROPERTY_REQUIRED:total_forward_energy",
    });
  });

  it("reads each meter's voltage in the same live request as its energy: cur_voltage by the model's scale, or each phase", async () => {
    // Tuya's documented raw phase example: 08 80 | 00 03 E8 | 00 27 10 is 217.6 V, 1 A, 10 W.
    const rawPhase = Buffer.from([0x08, 0x80, 0x00, 0x03, 0xe8, 0x00, 0x27, 0x10]).toString("base64");
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      if (url.includes("singlephase01/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "total_forward_energy", typeSpec: { type: "value", scale: 2, unit: "kWh" } },
          { code: "cur_voltage", typeSpec: { type: "value", scale: 1, unit: "V" } },
        ] }) } });
      }
      if (url.includes("threephase001/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "forward_energy_total", typeSpec: { type: "value", scale: 2, unit: "kW·h" } },
          { code: "phase_a", typeSpec: { type: "raw" } },
          { code: "phase_b", typeSpec: { type: "raw" } },
          { code: "phase_c", typeSpec: { type: "raw" } },
        ] }) } });
      }
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [{ code: "total_forward_energy", typeSpec: { scale: 2, unit: "kWh" } }] }) } });
      }
      if (url.includes("singlephase01/shadow")) {
        return json({ success: true, result: { properties: [
          { code: "total_forward_energy", value: 5000, time: 1_710_000_900_000 },
          { code: "cur_voltage", value: 2305, time: 1_710_000_800_000 },
        ] } });
      }
      if (url.includes("threephase001/shadow")) {
        return json({ success: true, result: { properties: [
          { code: "forward_energy_total", value: 120050, time: 1_710_000_900_000 },
          { code: "phase_a", value: rawPhase, time: 1_710_000_850_000 },
          { code: "phase_b", value: "{\"voltage\":219.1,\"electricCurrent\":1.0,\"power\":10.0}", time: 1_710_000_860_000 },
        ] } });
      }
      return json({ success: true, result: { properties: [{ code: "total_forward_energy", value: 100, time: 1_710_000_900_000 }] } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    const readings = await client.readLatestEnergy({ devices: [
      { deviceId: "singlephase01", sourceLabel: "Lift" },
      { deviceId: "threephase001", sourceLabel: "AHU 8B" },
      { deviceId: "novoltage0001", sourceLabel: "Lights" },
    ] });

    expect(readings).toEqual([
      { sourceLabel: "Lift", energyKwh: 50, reportedAt: "2024-03-09T16:15:00.000Z", voltage: { phases: [230.5], reportedAt: "2024-03-09T16:13:20.000Z" } },
      { sourceLabel: "AHU 8B", energyKwh: 1200.5, reportedAt: "2024-03-09T16:15:00.000Z", voltage: { phases: [217.6, 219.1, null], reportedAt: "2024-03-09T16:14:20.000Z" } },
      { sourceLabel: "Lights", energyKwh: 1, reportedAt: "2024-03-09T16:15:00.000Z" },
    ]);
    // One request per meter, as before: the voltage is asked for with the energy.
    expect(requested.filter((url) => url.includes("/shadow/properties"))).toEqual([
      expect.stringContaining("/singlephase01/shadow/properties?codes=total_forward_energy%2Ccur_voltage"),
      expect.stringContaining("/threephase001/shadow/properties?codes=forward_energy_total%2Cphase_a%2Cphase_b%2Cphase_c"),
      expect.stringContaining("/novoltage0001/shadow/properties?codes=total_forward_energy"),
    ]);
    expect(requested.find((url) => url.includes("/novoltage0001/shadow"))).not.toContain("%2C");
  });

  it("still reads the energy when Tuya refuses the voltage codes for a device, and stops asking for them", async () => {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      if (url.includes("/model")) {
        return json({ success: true, result: { model: JSON.stringify({ properties: [
          { code: "total_forward_energy", typeSpec: { type: "value", scale: 2, unit: "kWh" } },
          { code: "cur_voltage", typeSpec: { type: "value", scale: 1, unit: "V" } },
        ] }) } });
      }
      if (url.includes("%2C")) return json({ success: false, code: "1109", msg: "param is illegal" });
      return json({ success: true, result: { properties: [{ code: "total_forward_energy", value: 5000, time: 1_710_000_900_000 }] } });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });
    const devices = [{ deviceId: "singlephase01", sourceLabel: "Lift" }];

    expect(await client.readLatestEnergy({ devices })).toEqual([{ sourceLabel: "Lift", energyKwh: 50, reportedAt: "2024-03-09T16:15:00.000Z" }]);
    await client.readLatestEnergy({ devices });
    expect(requested.filter((url) => url.includes("/shadow/properties")).map((url) => url.includes("%2C"))).toEqual([true, false, false]);
  });

  it("decodes a phase's voltage only from the two forms Tuya publishes, and nothing it would have to guess", () => {
    expect(parsePhaseVoltage({ voltage: 231.4, electricCurrent: 2, power: 400 })).toBe(231.4);
    expect(parsePhaseVoltage("{\"voltage\":\"229.8\",\"electricCurrent\":1}")).toBe(229.8);
    expect(parsePhaseVoltage(Buffer.from([0x08, 0x80, 0x00, 0x03, 0xe8, 0x00, 0x27, 0x10]).toString("base64"))).toBe(217.6);
    expect(parsePhaseVoltage(Buffer.from([0x07, 0xc6, 0, 0, 0, 0, 0, 0]).toString("base64"))).toBe(199);
    // Other lengths (a different layout), garbage, and values that are no mains voltage are left unread.
    expect(parsePhaseVoltage(Buffer.from([0x08, 0x80, 0x00, 0x03, 0xe8, 0x00]).toString("base64"))).toBeNull();
    expect(parsePhaseVoltage(Buffer.from([0x08, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).toString("base64"))).toBeNull();
    expect(parsePhaseVoltage(Buffer.from([0xff, 0xff, 0, 0, 0, 0, 0, 0]).toString("base64"))).toBeNull();
    expect(parsePhaseVoltage("not a phase")).toBeNull();
    expect(parsePhaseVoltage("{\"electricCurrent\":1}")).toBeNull();
    expect(parsePhaseVoltage(230)).toBeNull();
  });

  it("keeps Tuya's sub-device flag and gateway on the device list, and lists a gateway's sub-devices", async () => {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("/token")) return json({ success: true, result: { access_token: "token-1", expire_time: 7_200 } });
      if (url.includes("/sub-devices")) {
        return json({ success: true, result: [
          { id: "zigbeemeter01", name: "Lift", online: true, category: "zndb" },
          { id: "zigbeemeter02", name: "Pump", online: false },
          { id: "zigbeemeter01" },
          { name: "no id" },
          { id: "bad id!" },
        ] });
      }
      return json({ success: true, result: [
        { id: "gatewaydev001", name: "Gateway 264F board", category: "wg2", isOnline: true, sub: false },
        { id: "zigbeemeter01", name: "Lift", category: "zndb", isOnline: true, sub: true, gateway_id: "gatewaydev001" },
        { id: "wifimeter0001", name: "Main", category: "zndb", isOnline: true },
      ] });
    }) as unknown as typeof fetch;
    const client = createTuyaOpenApiClient({ accessId: "client-id", accessSecret: "secret", fetch: fetchMock, sleep: async () => undefined });

    expect(await client.listDevices()).toEqual([
      { id: "gatewaydev001", name: "Gateway 264F board", category: "wg2", online: true, sub: false },
      { id: "zigbeemeter01", name: "Lift", category: "zndb", online: true, sub: true, gatewayId: "gatewaydev001" },
      { id: "wifimeter0001", name: "Main", category: "zndb", online: true },
    ]);
    // The field names the list gave stay beside each summary, not in it: a copy carries none.
    const listed = await client.listDevices();
    expect(tuyaDeviceFieldNames(listed[1]!)).toEqual(["id", "name", "category", "isOnline", "sub", "gateway_id"]);
    expect(tuyaDeviceFieldNames({ ...listed[1]! })).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain("isOnline");
    expect(await client.listSubDevices!("gatewaydev001")).toEqual(["zigbeemeter01", "zigbeemeter02"]);
    expect(requested.at(-1)).toContain("/v1.0/devices/gatewaydev001/sub-devices");
    await expect(client.listSubDevices!("../other")).rejects.toThrow("ENERGYIQ_TUYA_DEVICE_ID_INVALID");
  });
});

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json" },
});
