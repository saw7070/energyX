/**
 * The meter alerts the server keeps (apps/api energy-meter-alerts.ts), as the bell shows them: meters that stopped
 * sending (for the people who look after the hardware), a meter that used power it should never use, hours of
 * unusual use, and voltage that stayed low (for the people who run the site). The server sends only what this reader may see; the wording is the
 * page's, in the reader's language. Alerts seen within the hour from live readings (`details.live`) say so, with the
 * hour they are about.
 *
 * The shapes match the API (`GET /api/v1/energy/projects/:id/alerts` → `meterAlerts`, and
 * `/api/v1/energy/projects/:id/meter-alerts/settings`) field for field.
 */
import { configApi, type EnergyProjectAlertsDto } from "../../../lib/config-api";
import { intlLocale, type EnergyIqLocale, type Translate } from "./energyiq-messages";
import type { notificationMessages } from "./notification-messages";

export type MeterAlertKind = "meter_offline" | "never_used" | "usage_pattern" | "usage_pattern_more" | "low_voltage";
export type MeterAlertDto = {
  key: string;
  /** The key a reader marks read; meters sending again have their own, so that news is shown once. */
  readKey: string;
  kind: MeterAlertKind;
  status: "open" | "resolved";
  openedAt: string;
  resolvedAt?: string;
  details: Record<string, unknown>;
};
/** `hardware`: whether this reader looks after the hardware; absent from servers before it was sent (then treated as true). */
export type ProjectAlertsWithMetersDto = EnergyProjectAlertsDto & { meterAlerts?: MeterAlertDto[]; hardware?: boolean };

export type MeterAlertSettingsDto = {
  projectId: string;
  /** Unusual hourly use alerts; on by default. */
  patternAlerts: boolean;
  /** Extra addresses for stopped-meter alerts, shown only to the people who may change them. */
  hardwareEmails: string[];
  maxHardwareEmails: number;
  /** The low-voltage alert: on by default, below 207 V for 10 minutes, over once back to 216 V. */
  voltageAlerts?: VoltageAlertSettings;
  voltageAlertDefaults?: VoltageAlertSettings;
  voltageAlertLimits?: { minVolts: number; maxVolts: number; minMinutes: number; maxMinutes: number };
  canEditPattern: boolean;
  canEditRecipients: boolean;
};
export type VoltageAlertSettings = { enabled: boolean; lowVolts: number; clearVolts: number; minutes: number };

export const getMeterAlertSettings = (projectId: string): Promise<MeterAlertSettingsDto> =>
  Promise.resolve().then(() => configApi.meterAlertSettingsRequest<MeterAlertSettingsDto>(projectId));
export const updateMeterAlertSettings = (projectId: string, body: { patternAlerts?: boolean; hardwareEmails?: string[]; voltageAlerts?: Partial<VoltageAlertSettings> }): Promise<MeterAlertSettingsDto> =>
  Promise.resolve().then(() => configApi.meterAlertSettingsRequest<MeterAlertSettingsDto>(projectId, { method: "PUT", body: JSON.stringify(body) }));

export type MeterAlertBellKind = "meter-offline" | "never-used" | "pattern" | "voltage";
export type MeterAlertEntry = {
  key: string;
  readKey: string;
  tone: "warning" | "info";
  kind: MeterAlertBellKind;
  title: string;
  detail: string;
  href: string;
  at: string;
  /** The meters an open stopped-sending alert covers, so the bell does not list them again as stopped. */
  quietMeterIds: string[];
};

type NotificationTranslate = Translate<Extract<keyof typeof notificationMessages.en, string>>;
type OfflineMeter = { id: string; name: string; since: string };

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const meters = (value: unknown): OfflineMeter[] => Array.isArray(value)
  ? value.flatMap((item) => {
    const meter = item as Partial<OfflineMeter> | null;
    return meter && typeof meter.id === "string" && typeof meter.since === "string" ? [{ id: meter.id, name: text(meter.name) || meter.id, since: meter.since }] : [];
  })
  : [];

/** "198 V", to a tenth of a volt at most. */
const volts = (value: number): string => `${Math.round(value * 10) / 10} V`;

/** The bell's entries for the meter alerts, in the reader's language and the site's time zone (Singapore by default). */
export function meterAlertEntries(alerts: readonly MeterAlertDto[], input: { t: NotificationTranslate; locale: EnergyIqLocale; projectId: string; timeZone?: string }): MeterAlertEntry[] {
  const { t, projectId } = input;
  const locale = intlLocale(input.locale);
  const timeZone = input.timeZone ?? "Asia/Singapore";
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone }).format(new Date(iso));
  const clock = (iso: string) => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: new Date(iso).getUTCMinutes() ? "2-digit" : undefined, timeZone }).format(new Date(iso));
  const day = (iso: string) => new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone }).format(new Date(iso));
  /** A span of whole hours, such as "2–3 pm" (with plain spaces: Intl puts narrow ones before "pm"). */
  const span = (from: string, to: string) => new Intl.DateTimeFormat(locale, { hour: "numeric", timeZone }).formatRange(new Date(from), new Date(to)).replace(/[\u2009\u202f]/gu, " ");
  const energy = (value: number, unit: "kW" | "kWh") => `${value.toLocaleString(locale, { maximumFractionDigits: value < 1 ? 2 : 1, minimumFractionDigits: value < 1 ? 2 : 1 })} ${unit}`;
  const facility = `/energyiq/project-configuration?${new URLSearchParams({ projectId, tab: "availability" })}`;
  const analysis = `/energyiq/analysis?${new URLSearchParams({ projectId })}`;
  return alerts.flatMap((alert): MeterAlertEntry[] => {
    const details = alert.details ?? {};
    const base = { key: alert.readKey, readKey: alert.readKey, at: alert.resolvedAt && alert.readKey !== alert.key ? alert.resolvedAt : alert.openedAt };
    if (alert.kind === "meter_offline") {
      const list = meters(details.meters);
      if (!list.length) return [];
      const since = text(details.since) || list[0]!.since;
      const area = text(details.location);
      if (alert.status === "resolved") {
        // Over: the only news is that the meters are sending again. History from a site's first check, and an alert
        // that closed without the meters coming back (no longer watched, filled in on time), are not news at all.
        const back = text(details.back);
        if (!back || details.seeded === true) return [];
        const title = list.length === 1
          ? t("meterOffline.backOne", { name: list[0]!.name })
          : area ? t("meterOffline.backGroup", { count: list.length, area }) : t("meterOffline.backMany", { count: list.length });
        const detail = t(number(details.filledLateKwh) > 0 ? "meterOffline.back" : "meterOffline.backPlain", { since: when(since), when: when(back) });
        return [{ ...base, tone: "info", kind: "meter-offline", title, detail, href: facility, quietMeterIds: [] }];
      }
      const title = list.length === 1
        ? t("meterOffline.one", { name: list[0]!.name, when: when(since) })
        : area ? t("meterOffline.group", { count: list.length, area, time: clock(since) }) : t("meterOffline.many", { count: list.length, when: when(since) });
      const names = list.slice(0, 4).map((meter) => meter.name).join(", ") + (list.length > 4 ? "…" : "");
      const detail = list.length === 1 ? t("meterOffline.detail") : t("meterOffline.detailGroup", { names });
      return [{ ...base, tone: "warning", kind: "meter-offline", title, detail, href: facility, quietMeterIds: list.map((meter) => meter.id) }];
    }
    if (alert.kind === "never_used") {
      const start = text(details.start) || alert.openedAt;
      const hours = Math.max(1, number(details.hours));
      const detail = [
        hours > 1 ? t("neverUsed.detailMany", { hours, when: when(start) }) : t("neverUsed.detailOne", { date: day(start) }),
        details.ongoing === true ? t("neverUsed.still") : "",
        details.live === true ? t("neverUsed.live") : "",
      ].filter(Boolean).join(" ");
      return [{
        ...base, tone: "warning", kind: "never-used", href: analysis, quietMeterIds: [],
        title: t("neverUsed.title", { name: text(details.meterName), kwh: energy(number(details.totalKwh), "kWh"), time: clock(start) }), detail,
      }];
    }
    if (alert.kind === "usage_pattern") {
      const at = text(details.at) || text(details.start) || alert.openedAt;
      const direction = details.direction === "zero" || details.direction === "low" ? details.direction : "high";
      const hours = Math.max(1, number(details.hours));
      const end = text(details.end);
      if (details.live === true) {
        // Seen within the hour from live readings: named by its hour (or, for use that stopped, its hours).
        const start = text(details.start) || at;
        const from = direction === "zero" ? start : at;
        const to = direction === "zero" && end ? end : new Date(Date.parse(from) + 3_600_000).toISOString();
        const values = { name: text(details.meterName), kw: energy(number(details.kwh), "kW"), usual: energy(number(details.usualKwh), "kW"), window: span(from, to) };
        return [{
          ...base, tone: "warning", kind: "pattern", href: analysis, quietMeterIds: [],
          // The whole site (its official total), named by the site.
          title: details.scope === "site"
            ? (direction === "high" ? t("pattern.siteHigh", values) : t("pattern.siteLow", values))
            : direction === "zero" ? t("pattern.liveZero", values) : direction === "low" ? t("pattern.liveLow", values) : t("pattern.liveHigh", values),
          detail: alert.status === "resolved" && end && details.ongoing === false
            ? t("pattern.liveBack", { date: day(start), time: clock(end) })
            : hours > 1 ? t("pattern.liveMany", { date: day(start), hours }) : t("pattern.liveHour", { date: day(start) }),
        }];
      }
      return [{
        ...base, tone: "warning", kind: "pattern", href: analysis, quietMeterIds: [],
        title: t(`pattern.${direction}`, { name: text(details.meterName), kw: energy(number(details.kwh), "kW"), usual: energy(number(details.usualKwh), "kW"), time: clock(at) }),
        detail: alert.status === "resolved" && end && details.ongoing === false
          ? t(hours === 1 ? "pattern.detailHourBack" : "pattern.detailBack", { date: day(text(details.start) || at), hours, time: clock(end) })
          : t(hours === 1 ? "pattern.detailHour" : "pattern.detail", { date: day(text(details.start) || at), hours }),
      }];
    }
    if (alert.kind === "low_voltage") {
      const list = meters(details.meters);
      if (!list.length) return [];
      const since = text(details.since) || list[0]!.since;
      const lowest = volts(number(details.lowestVolts));
      if (alert.status === "resolved") {
        const back = text(details.back);
        if (!back) return [];
        return [{
          ...base, tone: "info", kind: "voltage", href: facility, quietMeterIds: [],
          title: list.length === 1 ? t("voltage.backOne", { name: list[0]!.name }) : t("voltage.backMany", { count: list.length }),
          detail: t("voltage.back", { since: when(since), when: when(back), volts: lowest }),
        }];
      }
      const gateway = text(details.gateway);
      const low = volts(number(details.lowVolts) || 207);
      const minutes = number(details.minutes) || 10;
      const names = list.slice(0, 4).map((meter) => meter.name).join(", ") + (list.length > 4 ? "…" : "");
      return [{
        ...base, tone: "warning", kind: "voltage", href: facility, quietMeterIds: [],
        title: list.length === 1
          ? t("voltage.one", { name: list[0]!.name, volts: lowest, when: when(since) })
          : gateway ? t("voltage.gateway", { count: list.length, gateway, volts: lowest, when: when(since) }) : t("voltage.many", { count: list.length, volts: lowest, when: when(since) }),
        detail: list.length === 1 ? t("voltage.detail", { low, minutes }) : t("voltage.detailGroup", { names, low, minutes }),
      }];
    }
    if (alert.kind === "usage_pattern_more") {
      const names = Array.isArray(details.names) ? (details.names as unknown[]).map(text).filter(Boolean) : [];
      const count = number(details.count);
      if (!count) return [];
      return [{
        ...base, tone: "info", kind: "pattern", href: analysis, quietMeterIds: [],
        title: t("patternMore.title", { count }), detail: t("patternMore.detail", { names: names.join(", ") + (count > names.length ? "…" : "") }),
      }];
    }
    return [];
  });
}
