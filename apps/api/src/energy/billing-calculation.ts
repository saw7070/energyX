/**
 * Tenant billing for one site and one billing period, worked out day by day.
 *
 * Each day, a room's metered use is shared between the tenants living there that day in proportion to the beds they
 * rent (one room and one meter is the simplest case: one tenant, one bed). A common area's use (a shared kitchen,
 * a corridor) is shared between the tenants of the rooms it serves, by occupied bed or by occupied room. Use on a day
 * when nobody lives there is nobody's to pay: it is reported as unbilled. A tenant who moves out mid-month is billed
 * up to and including their last day, and the rest of the month is shared by those who stay.
 *
 * A tenant's free allowance (for example the first 200 kWh a month) is pro-rated by the days they lived there in the
 * period. With a time-of-day rate, every share is split into peak and off-peak use the same way, and the allowance is
 * taken from both in proportion.
 */

export type BillingDate = string; // YYYY-MM-DD, the site's local date

export type BillingRate =
  | { kind: "flat"; pricePerKwh: number }
  | { kind: "time_of_day"; peakPricePerKwh: number; offPeakPricePerKwh: number };

export type BillingRoom = {
  id: string;
  name: string;
  beds: number;
  meterIds: string[];
};

export type BillingCommonArea = {
  id: string;
  name: string;
  meterIds: string[];
  roomIds: string[];
  split: "per_bed" | "per_room";
};

export type BillingTenant = {
  id: string;
  name: string;
  roomId: string;
  beds: number;
  moveIn: BillingDate;
  moveOut?: BillingDate | null;
  /** Free kWh a month; pro-rated by the days lived in the period. */
  allowanceKwhPerMonth?: number | null;
  /** Overrides the site's rate for this tenant's contract. */
  rate?: BillingRate | null;
};

/** One meter's use on one local day. peakKwh is the part used in the peak hours (0 without a time-of-day rate). */
export type MeterDayUse = {
  kwh: number;
  peakKwh: number;
  /** Some of the day's use was estimated (the meter caught up after being offline). */
  estimated: boolean;
};

/** meterId → local date → use. A day missing from the map had no readings at all. */
export type MeterUse = ReadonlyMap<string, ReadonlyMap<BillingDate, MeterDayUse>>;

export type BillingInput = {
  /** Inclusive local dates. */
  periodFrom: BillingDate;
  periodTo: BillingDate;
  rate: BillingRate;
  rooms: BillingRoom[];
  commonAreas: BillingCommonArea[];
  tenants: BillingTenant[];
  use: MeterUse;
};

export type BillingKwh = { peak: number; offPeak: number };

export type TenantBill = {
  tenantId: string;
  tenantName: string;
  roomId: string;
  /** The part of the period this tenant lived there, inclusive. */
  from: BillingDate;
  to: BillingDate;
  days: number;
  /** True when the tenant's last day falls in this period: this is their final bill. */
  finalBill: boolean;
  roomKwh: BillingKwh;
  commonAreas: Array<{ commonAreaId: string; name: string; kwh: BillingKwh }>;
  allowanceKwh: number;
  chargeableKwh: BillingKwh;
  rate: BillingRate;
  peakAmount: number;
  offPeakAmount: number;
  amount: number;
};

export type UnbilledUse = { kind: "room" | "common_area"; id: string; name: string; kwh: number };

export type MeterReadingIssue = {
  meterId: string;
  /** Days in the period with no readings at all. */
  missingDays: BillingDate[];
  /** Days whose use was partly estimated. */
  estimatedDays: BillingDate[];
};

export type BillingResult = {
  periodFrom: BillingDate;
  periodTo: BillingDate;
  bills: TenantBill[];
  unbilled: UnbilledUse[];
  readingIssues: MeterReadingIssue[];
  totalMeteredKwh: number;
  totalBilledKwh: number;
};

export const billingDates = (from: BillingDate, to: BillingDate): BillingDate[] => {
  const dates: BillingDate[] = [];
  const end = parseDate(to);
  for (let day = parseDate(from); day <= end; day += DAY_MS) dates.push(formatDate(day));
  return dates;
};

export const daysInMonth = (date: BillingDate): number => {
  const [year, month] = date.split("-").map(Number);
  return new Date(Date.UTC(year!, month!, 0)).getUTCDate();
};

export const livesOn = (tenant: BillingTenant, date: BillingDate): boolean =>
  tenant.moveIn <= date && (!tenant.moveOut || date <= tenant.moveOut);

export const calculateBilling = (input: BillingInput): BillingResult => {
  assertDate(input.periodFrom);
  assertDate(input.periodTo);
  if (input.periodFrom > input.periodTo) throw new Error("ENERGYIQ_BILLING_PERIOD_INVALID");
  const dates = billingDates(input.periodFrom, input.periodTo);
  const roomsById = new Map(input.rooms.map((room) => [room.id, room]));
  const shares = new Map<string, { room: BillingKwh; areas: Map<string, BillingKwh> }>();
  for (const tenant of input.tenants) {
    if (!roomsById.has(tenant.roomId)) throw new Error(`ENERGYIQ_BILLING_ROOM_UNKNOWN:${tenant.roomId}`);
    if (!(tenant.beds > 0)) throw new Error(`ENERGYIQ_BILLING_BEDS_INVALID:${tenant.id}`);
    assertDate(tenant.moveIn);
    if (tenant.moveOut) assertDate(tenant.moveOut);
    shares.set(tenant.id, { room: zero(), areas: new Map() });
  }
  const unbilled = new Map<string, UnbilledUse>();
  const addUnbilled = (kind: UnbilledUse["kind"], id: string, name: string, kwh: number): void => {
    if (kwh <= 0) return;
    const key = `${kind}:${id}`;
    const entry = unbilled.get(key) ?? { kind, id, name, kwh: 0 };
    entry.kwh += kwh;
    unbilled.set(key, entry);
  };
  let totalMeteredKwh = 0;

  for (const date of dates) {
    const livingByRoom = new Map<string, BillingTenant[]>();
    for (const tenant of input.tenants) {
      if (livesOn(tenant, date)) livingByRoom.set(tenant.roomId, [...(livingByRoom.get(tenant.roomId) ?? []), tenant]);
    }
    for (const room of input.rooms) {
      const use = metersUse(input.use, room.meterIds, date);
      totalMeteredKwh += use.peak + use.offPeak;
      const occupants = livingByRoom.get(room.id) ?? [];
      const beds = occupants.reduce((sum, tenant) => sum + tenant.beds, 0);
      if (beds === 0) {
        addUnbilled("room", room.id, room.name, use.peak + use.offPeak);
        continue;
      }
      for (const tenant of occupants) add(shares.get(tenant.id)!.room, use, tenant.beds / beds);
    }
    for (const area of input.commonAreas) {
      const use = metersUse(input.use, area.meterIds, date);
      totalMeteredKwh += use.peak + use.offPeak;
      const occupants = area.roomIds.flatMap((roomId) => livingByRoom.get(roomId) ?? []);
      if (occupants.length === 0) {
        addUnbilled("common_area", area.id, area.name, use.peak + use.offPeak);
        continue;
      }
      const occupiedRooms = new Map<string, BillingTenant[]>();
      for (const tenant of occupants) occupiedRooms.set(tenant.roomId, [...(occupiedRooms.get(tenant.roomId) ?? []), tenant]);
      const totalBeds = occupants.reduce((sum, tenant) => sum + tenant.beds, 0);
      for (const [, roomTenants] of occupiedRooms) {
        const roomBeds = roomTenants.reduce((sum, tenant) => sum + tenant.beds, 0);
        for (const tenant of roomTenants) {
          const fraction = area.split === "per_room"
            ? (1 / occupiedRooms.size) * (tenant.beds / roomBeds)
            : tenant.beds / totalBeds;
          const tenantAreas = shares.get(tenant.id)!.areas;
          const share = tenantAreas.get(area.id) ?? zero();
          add(share, use, fraction);
          tenantAreas.set(area.id, share);
        }
      }
    }
  }

  const bills: TenantBill[] = [];
  for (const tenant of input.tenants) {
    const from = tenant.moveIn > input.periodFrom ? tenant.moveIn : input.periodFrom;
    const to = tenant.moveOut && tenant.moveOut < input.periodTo ? tenant.moveOut : input.periodTo;
    if (from > to) continue;
    const days = billingDates(from, to).length;
    const share = shares.get(tenant.id)!;
    const total = zero();
    add(total, share.room, 1);
    for (const kwh of share.areas.values()) add(total, kwh, 1);
    const totalKwh = total.peak + total.offPeak;
    const allowanceKwh = Math.min(
      totalKwh,
      Math.max(0, tenant.allowanceKwhPerMonth ?? 0) * (days / daysInMonth(input.periodFrom)),
    );
    const chargeable = totalKwh > 0
      ? { peak: total.peak * (1 - allowanceKwh / totalKwh), offPeak: total.offPeak * (1 - allowanceKwh / totalKwh) }
      : zero();
    const rate = tenant.rate ?? input.rate;
    const peakPrice = rate.kind === "flat" ? rate.pricePerKwh : rate.peakPricePerKwh;
    const offPeakPrice = rate.kind === "flat" ? rate.pricePerKwh : rate.offPeakPricePerKwh;
    const peakAmount = money(chargeable.peak * peakPrice);
    const offPeakAmount = money(chargeable.offPeak * offPeakPrice);
    bills.push({
      tenantId: tenant.id,
      tenantName: tenant.name,
      roomId: tenant.roomId,
      from,
      to,
      days,
      finalBill: Boolean(tenant.moveOut && tenant.moveOut >= input.periodFrom && tenant.moveOut <= input.periodTo),
      roomKwh: roundKwh(share.room),
      commonAreas: input.commonAreas
        .filter((area) => share.areas.has(area.id))
        .map((area) => ({ commonAreaId: area.id, name: area.name, kwh: roundKwh(share.areas.get(area.id)!) })),
      allowanceKwh: round(allowanceKwh, 3),
      chargeableKwh: roundKwh(chargeable),
      rate,
      peakAmount,
      offPeakAmount,
      amount: money(peakAmount + offPeakAmount),
    });
  }

  const meterIds = [...new Set([...input.rooms, ...input.commonAreas].flatMap((place) => place.meterIds))];
  const readingIssues = meterIds.flatMap((meterId) => {
    const days = input.use.get(meterId);
    const missingDays = dates.filter((date) => !days?.has(date));
    const estimatedDays = dates.filter((date) => days?.get(date)?.estimated === true);
    return missingDays.length > 0 || estimatedDays.length > 0 ? [{ meterId, missingDays, estimatedDays }] : [];
  });
  const totalBilledKwh = bills.reduce((sum, bill) => {
    const areas = bill.commonAreas.reduce((areaSum, area) => areaSum + area.kwh.peak + area.kwh.offPeak, 0);
    return sum + bill.roomKwh.peak + bill.roomKwh.offPeak + areas;
  }, 0);
  return {
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    bills,
    unbilled: [...unbilled.values()].map((entry) => ({ ...entry, kwh: round(entry.kwh, 3) })),
    readingIssues,
    totalMeteredKwh: round(totalMeteredKwh, 3),
    totalBilledKwh: round(totalBilledKwh, 3),
  };
};

const metersUse = (use: MeterUse, meterIds: readonly string[], date: BillingDate): BillingKwh => {
  const total = zero();
  for (const meterId of meterIds) {
    const day = use.get(meterId)?.get(date);
    if (!day) continue;
    const peak = Math.max(0, Math.min(day.peakKwh, day.kwh));
    total.peak += peak;
    total.offPeak += Math.max(0, day.kwh - peak);
  }
  return total;
};

const zero = (): BillingKwh => ({ peak: 0, offPeak: 0 });
const add = (target: BillingKwh, value: BillingKwh, fraction: number): void => {
  target.peak += value.peak * fraction;
  target.offPeak += value.offPeak * fraction;
};
const round = (value: number, places: number): number => {
  const factor = 10 ** places;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};
const roundKwh = (value: BillingKwh): BillingKwh => ({ peak: round(value.peak, 3), offPeak: round(value.offPeak, 3) });
const money = (value: number): number => round(value, 2);

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const assertDate = (value: string): void => {
  if (!DATE.test(value) || formatDate(parseDate(value)) !== value) throw new Error(`ENERGYIQ_BILLING_DATE_INVALID:${value}`);
};
const parseDate = (value: BillingDate): number => Date.parse(`${value}T00:00:00.000Z`);
const formatDate = (ms: number): BillingDate => new Date(ms).toISOString().slice(0, 10);
