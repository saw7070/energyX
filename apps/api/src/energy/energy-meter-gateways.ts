/**
 * Which Tuya gateway each live meter is behind. A Zigbee meter is a sub-device of its gateway: when the gateway loses
 * power or its internet connection, every meter behind it goes offline together. Knowing the link lets the alerts name
 * the gateway ("3 meters behind Gateway 264F board went offline") instead of guessing it from meters stopping together.
 *
 * Where the links come from, cheapest first:
 * - the device list the 15-minute live check already reads (for which meters are online): Tuya's `sub` flag says whether
 *   a device is a sub-device (it marks gateways `sub` too, so a gateway is known by its category, never by that flag),
 *   and some of Tuya's device lists also name its gateway (`gateway_id`);
 * - otherwise each gateway in the account is asked for its sub-devices (GET /v1.0/devices/{device_id}/sub-devices),
 *   at most ten gateways, stopping once every meter that needs one has its gateway.
 * This runs about once a day per site (and as soon as a meter the live check reads has no link yet), so it adds a
 * handful of Tuya calls a day, never one per check. A meter whose gateway cannot be found keeps no link, and the alerts
 * fall back to grouping meters that stopped at about the same time. Gateway device IDs never leave the server: the
 * alerts know a gateway by its opaque ref and its name.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { EnergyIqLiveMeterStore } from "@datafoundry/metadata";

import { logger } from "../observability/logger.js";
import { tuyaDeviceFieldNames } from "./tuya-openapi-client.js";

const log = logger.child({ component: "meter-gateways" });
/** Links are read again after this long. */
export const GATEWAY_LINK_REFRESH_MS = 24 * 3_600_000;
/** At most this many gateways are asked for their sub-devices in one refresh. */
export const GATEWAY_LINK_MAX_CALLS = 10;

/** A device as the account's device list gives it. */
export type GatewayListDevice = { id: string; name?: string; category?: string; productName?: string; online: boolean; sub?: boolean; gatewayId?: string };

/** The opaque reference the browser and the alerts know a Tuya device by; its ID stays on the server. */
export const liveDeviceRef = (projectId: string, deviceId: string): string =>
  createHash("sha256").update(`energyiq-live:${projectId}:${deviceId}`).digest("hex").slice(0, 24);

/** Tuya's Zigbee gateway categories: "wg2" and the older "wg". */
const isGatewayCategory = (category: string | undefined): boolean => category === "wg2" || category === "wg";

/** A gateway by Tuya's category, or a device whose product calls itself a gateway. */
export const isTuyaGateway = (device: { category?: string | undefined; productName?: string | undefined }): boolean =>
  isGatewayCategory(device.category) || /gateway|网关/iu.test(device.productName ?? "");

/** Whether the site's links are due: a meter read live has none yet, or the oldest is a day old. */
export const gatewayLinksDue = (input: { db: DatabaseSync; projectId: string; meterPointIds: readonly string[]; now: number }): boolean => {
  const links = new EnergyIqLiveMeterStore(input.db).listGatewayLinks(input.projectId);
  const known = new Set(links.map((link) => link.meterPointId));
  return input.meterPointIds.some((id) => !known.has(id))
    || links.some((link) => input.now - Date.parse(link.checkedAt) >= GATEWAY_LINK_REFRESH_MS);
};

/** An answer that will be the same for every other gateway: the account is refused, or blocked, or its sign-in failed. */
const refusesAll = (error: unknown): boolean =>
  error instanceof Error && /:1106\b|:1114\b|:1004\b|:1010\b|:1011\b|token|ABORTED/iu.test(error.message);

/**
 * Works out each live meter's gateway, when due (or `force`), and keeps the links. Never throws for one gateway that
 * cannot be read: the meters it would have told about keep the link they had.
 */
export async function refreshGatewayLinks(input: {
  db: DatabaseSync;
  projectId: string;
  bindings: ReadonlyArray<{ meterPointId: string; deviceId: string }>;
  devices: readonly GatewayListDevice[];
  listSubDevices?: (gatewayId: string) => Promise<string[]>;
  now: number;
  force?: boolean;
}): Promise<{ refreshed: boolean; linked: number; calls: number }> {
  const meterPointIds = input.bindings.map((binding) => binding.meterPointId);
  if (!input.force && !gatewayLinksDue({ db: input.db, projectId: input.projectId, meterPointIds, now: input.now })) return { refreshed: false, linked: 0, calls: 0 };
  const store = new EnergyIqLiveMeterStore(input.db);
  const before = new Map(store.listGatewayLinks(input.projectId).map((link) => [link.meterPointId, link]));
  const byId = new Map(input.devices.map((device) => [device.id, device]));
  const gatewayOf = new Map<string, string>();
  for (const device of input.devices) if (device.gatewayId) gatewayOf.set(device.id, device.gatewayId);
  const bound = new Set(input.bindings.map((binding) => binding.deviceId));
  // A device the list calls not a sub-device (a Wi-Fi meter) has no gateway to find.
  const unresolved = () => input.bindings.filter((binding) => !gatewayOf.has(binding.deviceId) && byId.get(binding.deviceId)?.sub !== false);
  // Gateways by their category first, then by their product name, whatever their `sub` flag says: Tuya's device list
  // marks gateways `sub` too (every wg2 gateway on the first live sites is). Then, when the list says which devices are
  // not sub-devices, those (a gateway Tuya files under another category). Meters read by the site are never gateways.
  const unbound = input.devices.filter((device) => !bound.has(device.id));
  const candidates = [
    ...unbound.filter((device) => isGatewayCategory(device.category)),
    ...unbound.filter((device) => !isGatewayCategory(device.category) && isTuyaGateway(device)),
    ...unbound.filter((device) => device.sub === false && !isTuyaGateway(device)),
  ];
  let calls = 0;
  let complete = true;
  if (input.listSubDevices && unresolved().length) {
    for (const gateway of candidates) {
      if (!unresolved().length) break;
      if (calls >= GATEWAY_LINK_MAX_CALLS) {
        complete = false;
        break;
      }
      calls += 1;
      try {
        for (const id of await input.listSubDevices(gateway.id)) if (!gatewayOf.has(id)) gatewayOf.set(id, gateway.id);
      } catch (error) {
        complete = false;
        log.warn("sub-devices failed", { project_id: input.projectId, code: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
        if (refusesAll(error)) break;
      }
    }
  } else if (unresolved().length) {
    complete = false;
  }
  const links = input.bindings.map((binding): { meterPointId: string; gatewayDeviceId?: string; gatewayName?: string } => {
    const gatewayId = gatewayOf.get(binding.deviceId);
    const previous = before.get(binding.meterPointId);
    // Not found this time because a gateway could not be asked: the link it had still stands.
    const kept = !gatewayId && !complete && byId.get(binding.deviceId)?.sub !== false ? previous?.gatewayDeviceId : undefined;
    const id = gatewayId ?? kept;
    if (!id) return { meterPointId: binding.meterPointId };
    // A device Tuya has no name for is listed under its ID: that is not a name to show anyone.
    const listed = byId.get(id)?.name;
    const name = (listed && listed !== id ? listed : undefined) ?? (previous?.gatewayDeviceId === id ? previous.gatewayName : undefined);
    return { meterPointId: binding.meterPointId, gatewayDeviceId: id, ...(name ? { gatewayName: name } : {}) };
  });
  store.replaceGatewayLinks(input.projectId, links, new Date(input.now));
  const linked = links.filter((link) => link.gatewayDeviceId).length;
  log.info("refreshed", { project_id: input.projectId, meters: links.length, linked, calls });
  if (linked < links.length) log.info("gateway lookup details", gatewayLookupDetails({ projectId: input.projectId, devices: input.devices, bound, candidates: candidates.length, calls, canAskGateways: !!input.listSubDevices }));
  return { refreshed: true, linked, calls };
}

const subFlag = (device: GatewayListDevice): string => (device.sub === undefined ? "missing" : String(device.sub));

const countBy = (values: readonly string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
};

/**
 * What Tuya's device list said, when some meters' gateway could not be found: kinds of device, the `sub` flags of the
 * meters and of the gateways, how many name a gateway, the product names of the devices that are not meters (a
 * gateway's product says so) and the field names the list gives. Never a device ID or a device's own name. Logged at
 * most about once a day per site.
 */
export function gatewayLookupDetails(input: {
  projectId: string;
  devices: readonly GatewayListDevice[];
  bound: ReadonlySet<string>;
  candidates: number;
  calls: number;
  canAskGateways: boolean;
}): Record<string, unknown> {
  const meters = input.devices.filter((device) => input.bound.has(device.id));
  const others = input.devices.filter((device) => !input.bound.has(device.id));
  const fields = new Set<string>();
  for (const device of input.devices) for (const name of tuyaDeviceFieldNames(device) ?? []) fields.add(name);
  return {
    project_id: input.projectId,
    devices: input.devices.length,
    meters_bound: input.bound.size,
    meters_listed: meters.length,
    categories: countBy(input.devices.map((device) => device.category ?? "none")),
    meter_categories: countBy(meters.map((device) => device.category ?? "none")),
    meter_sub: countBy(meters.map(subFlag)),
    gateway_sub: countBy(others.filter(isTuyaGateway).map(subFlag)),
    gateway_named: input.devices.filter((device) => device.gatewayId).length,
    other_products: [...new Set(others.map((device) => (device.productName ?? "none").slice(0, 40)))].slice(0, 12),
    gateway_candidates: input.candidates,
    sub_device_calls: input.calls,
    can_ask_gateways: input.canAskGateways,
    fields: [...fields].sort().slice(0, 60),
  };
}

export type MeterGateway = { /** Opaque: safe to use in keys. */ key: string; name?: string };

/** Each meter's gateway, by meter id, for the meters whose gateway is known. */
export const readMeterGateways = (db: DatabaseSync, projectId: string): Map<string, MeterGateway> =>
  new Map(new EnergyIqLiveMeterStore(db).listGatewayLinks(projectId).flatMap((link) => link.gatewayDeviceId
    ? [[link.meterPointId, { key: liveDeviceRef(projectId, link.gatewayDeviceId), ...(link.gatewayName ? { name: link.gatewayName } : {}) }] as const]
    : []));
