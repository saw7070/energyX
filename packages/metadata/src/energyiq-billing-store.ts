import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * Tenant billing for a site: who issues the invoices and at what price, the rooms and the meters that measure them,
 * common areas shared between rooms, the tenants and their contracts, and the invoices themselves. What a tenant owes
 * is worked out from the readings when invoices are prepared; a prepared invoice keeps its own copy of the figures,
 * and an issued one never changes (a wrong one is voided and prepared again).
 */

export type EnergyIqBillingSettings = {
  projectId: string;
  /** Prepare each month's invoices automatically on the 1st, for the month before. */
  monthlyDrafts: boolean;
  /** Also issue them, unless a meter is missing readings in the month. */
  autoIssue: boolean;
  currency: string;
  /** What tenants pay per kWh (the off-peak price when peakPricePerKwh is set). */
  pricePerKwh: number;
  /** What tenants pay per kWh inside the site's peak hours (from its published rate), if different. */
  peakPricePerKwh?: number;
  issuerName: string;
  /** Address, registration number and contact details, one per line. */
  issuerDetails: string;
  /** The client's logo for invoices: a PNG or JPEG data URL. */
  logoDataUrl?: string;
  invoicePrefix: string;
  nextInvoiceNumber: number;
  paymentTermsDays: number;
  paymentNote?: string;
  updatedBy?: string;
  updatedAt?: string;
};

export type EnergyIqBillingRoom = {
  id: string;
  projectId: string;
  name: string;
  beds: number;
  meterIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type EnergyIqBillingCommonArea = {
  id: string;
  projectId: string;
  name: string;
  meterIds: string[];
  roomIds: string[];
  /** Shared by occupied bed (the default) or equally by occupied room. */
  split: "per_bed" | "per_room";
  createdAt: string;
  updatedAt: string;
};

export type EnergyIqBillingTenant = {
  id: string;
  projectId: string;
  name: string;
  email?: string;
  phone?: string;
  roomId: string;
  beds: number;
  /** Local dates; the move-out date is the tenant's last day. */
  moveIn: string;
  moveOut?: string;
  allowanceKwhPerMonth?: number;
  /** The tenant's own contract price, instead of the site's. */
  pricePerKwh?: number;
  peakPricePerKwh?: number;
  note?: string;
  createdAt: string;
  updatedAt: string;
};

export type EnergyIqBillingInvoiceStatus = "draft" | "issued" | "void";

export type EnergyIqBillingInvoice = {
  id: string;
  projectId: string;
  tenantId: string;
  /** The billing month, YYYY-MM. */
  periodKey: string;
  periodFrom: string;
  periodTo: string;
  status: EnergyIqBillingInvoiceStatus;
  number?: string;
  issueDate?: string;
  dueDate?: string;
  currency: string;
  amount: number;
  /** The figures and names as prepared (tenant, room, rates, kWh by part, reading problems). */
  details: Record<string, unknown>;
  createdAt: string;
  issuedAt?: string;
  issuedBy?: string;
  voidedAt?: string;
  voidedBy?: string;
};

export type EnergyIqBillingDraftInput = {
  tenantId: string;
  periodFrom: string;
  periodTo: string;
  currency: string;
  amount: number;
  details: Record<string, unknown>;
};

/** Migration 0061: tenant billing. */
export const initializeEnergyIqBillingSchema = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS energyiq_billing_settings (
      project_id TEXT PRIMARY KEY,
      monthly_drafts INTEGER NOT NULL DEFAULT 0,
      auto_issue INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL,
      price_per_kwh REAL NOT NULL,
      peak_price_per_kwh REAL,
      issuer_name TEXT NOT NULL,
      issuer_details TEXT NOT NULL,
      logo_data_url TEXT,
      invoice_prefix TEXT NOT NULL,
      next_invoice_number INTEGER NOT NULL DEFAULT 1,
      payment_terms_days INTEGER NOT NULL DEFAULT 14,
      payment_note TEXT,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS energyiq_billing_rooms (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      beds INTEGER NOT NULL,
      meter_ids_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_energyiq_billing_rooms_project ON energyiq_billing_rooms(project_id, name);
    CREATE TABLE IF NOT EXISTS energyiq_billing_common_areas (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      meter_ids_json TEXT NOT NULL,
      room_ids_json TEXT NOT NULL,
      split TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_energyiq_billing_common_areas_project ON energyiq_billing_common_areas(project_id, name);
    CREATE TABLE IF NOT EXISTS energyiq_billing_tenants (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      room_id TEXT NOT NULL,
      beds INTEGER NOT NULL,
      move_in TEXT NOT NULL,
      move_out TEXT,
      allowance_kwh REAL,
      price_per_kwh REAL,
      peak_price_per_kwh REAL,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_energyiq_billing_tenants_project ON energyiq_billing_tenants(project_id, room_id);
    CREATE TABLE IF NOT EXISTS energyiq_billing_invoices (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      period_key TEXT NOT NULL,
      period_from TEXT NOT NULL,
      period_to TEXT NOT NULL,
      status TEXT NOT NULL,
      number TEXT,
      issue_date TEXT,
      due_date TEXT,
      currency TEXT NOT NULL,
      amount REAL NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      issued_at TEXT,
      issued_by TEXT,
      voided_at TEXT,
      voided_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_energyiq_billing_invoices_project ON energyiq_billing_invoices(project_id, period_key, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_energyiq_billing_invoices_number ON energyiq_billing_invoices(project_id, number)
      WHERE number IS NOT NULL;
    CREATE TABLE IF NOT EXISTS energyiq_billing_runs (
      project_id TEXT NOT NULL,
      period_key TEXT NOT NULL,
      outcome TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, period_key)
    );
  `);
};

const MAX_ROOMS = 5_000;
const MAX_COMMON_AREAS = 500;
const MAX_TENANTS = 10_000;
const MAX_METERS_PER_PLACE = 50;
const MAX_LOGO_DATA_URL_LENGTH = 560_000; // about 400 KB of image
const LOGO_DATA_URL = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const CURRENCY = /^[A-Z]{3}$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export class EnergyIqBillingStore {
  constructor(private readonly db: DatabaseSync) {}

  getSettings(projectId: string): EnergyIqBillingSettings | undefined {
    const row = this.db.prepare("SELECT * FROM energyiq_billing_settings WHERE project_id = ?").get(projectId) as Record<string, unknown> | undefined;
    return row ? mapSettings(row) : undefined;
  }

  saveSettings(projectId: string, input: Record<string, unknown>, userId: string, now = new Date()): EnergyIqBillingSettings {
    const previous = this.getSettings(projectId);
    const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
    if (!CURRENCY.test(currency)) throw new Error("ENERGYIQ_BILLING_CURRENCY_INVALID");
    const pricePerKwh = price(input.pricePerKwh, "ENERGYIQ_BILLING_PRICE_INVALID");
    if (pricePerKwh === undefined) throw new Error("ENERGYIQ_BILLING_PRICE_REQUIRED");
    const peakPricePerKwh = price(input.peakPricePerKwh, "ENERGYIQ_BILLING_PRICE_INVALID");
    const issuerName = text(input.issuerName, 120);
    if (!issuerName) throw new Error("ENERGYIQ_BILLING_ISSUER_REQUIRED");
    const logoDataUrl = input.logoDataUrl === null || input.logoDataUrl === undefined || input.logoDataUrl === "" ? undefined : input.logoDataUrl;
    if (logoDataUrl !== undefined && (typeof logoDataUrl !== "string" || logoDataUrl.length > MAX_LOGO_DATA_URL_LENGTH || !LOGO_DATA_URL.test(logoDataUrl))) {
      throw new Error("ENERGYIQ_BILLING_LOGO_INVALID");
    }
    const invoicePrefix = text(input.invoicePrefix, 20) ?? "INV-";
    if (!/^[A-Za-z0-9/_-]*$/u.test(invoicePrefix)) throw new Error("ENERGYIQ_BILLING_PREFIX_INVALID");
    const paymentTermsDays = input.paymentTermsDays === undefined ? previous?.paymentTermsDays ?? 14 : Number(input.paymentTermsDays);
    if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 120) throw new Error("ENERGYIQ_BILLING_TERMS_INVALID");
    const settings = {
      monthlyDrafts: input.monthlyDrafts === true,
      autoIssue: input.monthlyDrafts === true && input.autoIssue === true,
      issuerDetails: text(input.issuerDetails, 600, true) ?? "",
      paymentNote: text(input.paymentNote, 600, true),
    };
    this.db.prepare(`
      INSERT INTO energyiq_billing_settings (
        project_id, monthly_drafts, auto_issue, currency, price_per_kwh, peak_price_per_kwh, issuer_name, issuer_details,
        logo_data_url, invoice_prefix, next_invoice_number, payment_terms_days, payment_note, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id) DO UPDATE SET
        monthly_drafts = excluded.monthly_drafts, auto_issue = excluded.auto_issue, currency = excluded.currency,
        price_per_kwh = excluded.price_per_kwh, peak_price_per_kwh = excluded.peak_price_per_kwh,
        issuer_name = excluded.issuer_name, issuer_details = excluded.issuer_details, logo_data_url = excluded.logo_data_url,
        invoice_prefix = excluded.invoice_prefix, payment_terms_days = excluded.payment_terms_days,
        payment_note = excluded.payment_note, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).run(
      projectId, settings.monthlyDrafts ? 1 : 0, settings.autoIssue ? 1 : 0, currency, pricePerKwh, peakPricePerKwh ?? null,
      issuerName, settings.issuerDetails, logoDataUrl ?? null, invoicePrefix, previous?.nextInvoiceNumber ?? 1, paymentTermsDays,
      settings.paymentNote ?? null, userId, now.toISOString(),
    );
    return this.getSettings(projectId)!;
  }

  listRooms(projectId: string): EnergyIqBillingRoom[] {
    return (this.db.prepare("SELECT * FROM energyiq_billing_rooms WHERE project_id = ? ORDER BY name COLLATE NOCASE, id").all(projectId) as Array<Record<string, unknown>>)
      .map(mapRoom);
  }

  saveRoom(projectId: string, input: Record<string, unknown>, roomId?: string, now = new Date()): EnergyIqBillingRoom {
    const existing = roomId ? this.findOne<EnergyIqBillingRoom>("energyiq_billing_rooms", projectId, roomId, mapRoom, "ENERGYIQ_BILLING_ROOM_NOT_FOUND") : undefined;
    if (!existing) this.assertBelow("energyiq_billing_rooms", projectId, MAX_ROOMS, "ENERGYIQ_BILLING_ROOM_LIMIT");
    const name = text(input.name, 80);
    if (!name) throw new Error("ENERGYIQ_BILLING_ROOM_NAME_REQUIRED");
    const beds = wholeNumber(input.beds ?? 1, 1, 50, "ENERGYIQ_BILLING_BEDS_INVALID");
    const meterIds = stringList(input.meterIds, MAX_METERS_PER_PLACE, "ENERGYIQ_BILLING_METERS_INVALID");
    if (meterIds.length === 0) throw new Error("ENERGYIQ_BILLING_METERS_REQUIRED");
    const at = now.toISOString();
    const id = existing?.id ?? `billing-room-${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO energyiq_billing_rooms (id, project_id, name, beds, meter_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, beds = excluded.beds, meter_ids_json = excluded.meter_ids_json, updated_at = excluded.updated_at
    `).run(id, projectId, name, beds, JSON.stringify(meterIds), existing?.createdAt ?? at, at);
    return this.findOne<EnergyIqBillingRoom>("energyiq_billing_rooms", projectId, id, mapRoom, "ENERGYIQ_BILLING_ROOM_NOT_FOUND")!;
  }

  /** A room with tenants, or served by a common area, cannot be removed until they are moved or removed. */
  deleteRoom(projectId: string, roomId: string): void {
    this.findOne("energyiq_billing_rooms", projectId, roomId, mapRoom, "ENERGYIQ_BILLING_ROOM_NOT_FOUND");
    if (this.listTenants(projectId).some((tenant) => tenant.roomId === roomId)) throw new Error("ENERGYIQ_BILLING_ROOM_IN_USE_CONFLICT");
    if (this.listCommonAreas(projectId).some((area) => area.roomIds.includes(roomId))) throw new Error("ENERGYIQ_BILLING_ROOM_IN_USE_CONFLICT");
    this.db.prepare("DELETE FROM energyiq_billing_rooms WHERE project_id = ? AND id = ?").run(projectId, roomId);
  }

  listCommonAreas(projectId: string): EnergyIqBillingCommonArea[] {
    return (this.db.prepare("SELECT * FROM energyiq_billing_common_areas WHERE project_id = ? ORDER BY name COLLATE NOCASE, id").all(projectId) as Array<Record<string, unknown>>)
      .map(mapCommonArea);
  }

  saveCommonArea(projectId: string, input: Record<string, unknown>, areaId?: string, now = new Date()): EnergyIqBillingCommonArea {
    const existing = areaId
      ? this.findOne<EnergyIqBillingCommonArea>("energyiq_billing_common_areas", projectId, areaId, mapCommonArea, "ENERGYIQ_BILLING_COMMON_AREA_NOT_FOUND")
      : undefined;
    if (!existing) this.assertBelow("energyiq_billing_common_areas", projectId, MAX_COMMON_AREAS, "ENERGYIQ_BILLING_COMMON_AREA_LIMIT");
    const name = text(input.name, 80);
    if (!name) throw new Error("ENERGYIQ_BILLING_COMMON_AREA_NAME_REQUIRED");
    const meterIds = stringList(input.meterIds, MAX_METERS_PER_PLACE, "ENERGYIQ_BILLING_METERS_INVALID");
    if (meterIds.length === 0) throw new Error("ENERGYIQ_BILLING_METERS_REQUIRED");
    const roomIds = stringList(input.roomIds, MAX_ROOMS, "ENERGYIQ_BILLING_ROOMS_INVALID");
    if (roomIds.length === 0) throw new Error("ENERGYIQ_BILLING_ROOMS_REQUIRED");
    const known = new Set(this.listRooms(projectId).map((room) => room.id));
    if (roomIds.some((id) => !known.has(id))) throw new Error("ENERGYIQ_BILLING_ROOMS_INVALID");
    const split = input.split === "per_room" ? "per_room" : "per_bed";
    const at = now.toISOString();
    const id = existing?.id ?? `billing-area-${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO energyiq_billing_common_areas (id, project_id, name, meter_ids_json, room_ids_json, split, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, meter_ids_json = excluded.meter_ids_json, room_ids_json = excluded.room_ids_json,
        split = excluded.split, updated_at = excluded.updated_at
    `).run(id, projectId, name, JSON.stringify(meterIds), JSON.stringify(roomIds), split, existing?.createdAt ?? at, at);
    return this.findOne<EnergyIqBillingCommonArea>("energyiq_billing_common_areas", projectId, id, mapCommonArea, "ENERGYIQ_BILLING_COMMON_AREA_NOT_FOUND")!;
  }

  deleteCommonArea(projectId: string, areaId: string): void {
    this.findOne("energyiq_billing_common_areas", projectId, areaId, mapCommonArea, "ENERGYIQ_BILLING_COMMON_AREA_NOT_FOUND");
    this.db.prepare("DELETE FROM energyiq_billing_common_areas WHERE project_id = ? AND id = ?").run(projectId, areaId);
  }

  listTenants(projectId: string): EnergyIqBillingTenant[] {
    return (this.db.prepare("SELECT * FROM energyiq_billing_tenants WHERE project_id = ? ORDER BY name COLLATE NOCASE, id").all(projectId) as Array<Record<string, unknown>>)
      .map(mapTenant);
  }

  saveTenant(projectId: string, input: Record<string, unknown>, tenantId?: string, now = new Date()): EnergyIqBillingTenant {
    const existing = tenantId
      ? this.findOne<EnergyIqBillingTenant>("energyiq_billing_tenants", projectId, tenantId, mapTenant, "ENERGYIQ_BILLING_TENANT_NOT_FOUND")
      : undefined;
    if (!existing) this.assertBelow("energyiq_billing_tenants", projectId, MAX_TENANTS, "ENERGYIQ_BILLING_TENANT_LIMIT");
    const name = text(input.name, 120);
    if (!name) throw new Error("ENERGYIQ_BILLING_TENANT_NAME_REQUIRED");
    const email = text(input.email, 200);
    if (email && !EMAIL.test(email)) throw new Error("ENERGYIQ_BILLING_EMAIL_INVALID");
    const phone = text(input.phone, 40);
    const roomId = typeof input.roomId === "string" ? input.roomId : "";
    const room = this.listRooms(projectId).find((candidate) => candidate.id === roomId);
    if (!room) throw new Error("ENERGYIQ_BILLING_ROOMS_INVALID");
    const beds = wholeNumber(input.beds ?? 1, 1, room.beds, "ENERGYIQ_BILLING_BEDS_INVALID");
    const moveIn = date(input.moveIn, "ENERGYIQ_BILLING_MOVE_IN_INVALID");
    if (!moveIn) throw new Error("ENERGYIQ_BILLING_MOVE_IN_REQUIRED");
    const moveOut = date(input.moveOut, "ENERGYIQ_BILLING_MOVE_OUT_INVALID");
    if (moveOut && moveOut < moveIn) throw new Error("ENERGYIQ_BILLING_MOVE_OUT_INVALID");
    const allowance = input.allowanceKwhPerMonth === null || input.allowanceKwhPerMonth === undefined || input.allowanceKwhPerMonth === ""
      ? undefined
      : Number(input.allowanceKwhPerMonth);
    if (allowance !== undefined && (!Number.isFinite(allowance) || allowance < 0 || allowance > 100_000)) throw new Error("ENERGYIQ_BILLING_ALLOWANCE_INVALID");
    const pricePerKwh = price(input.pricePerKwh, "ENERGYIQ_BILLING_PRICE_INVALID");
    const peakPricePerKwh = price(input.peakPricePerKwh, "ENERGYIQ_BILLING_PRICE_INVALID");
    const note = text(input.note, 500, true);
    const at = now.toISOString();
    const id = existing?.id ?? `billing-tenant-${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO energyiq_billing_tenants (
        id, project_id, name, email, phone, room_id, beds, move_in, move_out, allowance_kwh, price_per_kwh, peak_price_per_kwh,
        note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, phone = excluded.phone, room_id = excluded.room_id,
        beds = excluded.beds, move_in = excluded.move_in, move_out = excluded.move_out, allowance_kwh = excluded.allowance_kwh,
        price_per_kwh = excluded.price_per_kwh, peak_price_per_kwh = excluded.peak_price_per_kwh, note = excluded.note,
        updated_at = excluded.updated_at
    `).run(
      id, projectId, name, email ?? null, phone ?? null, roomId, beds, moveIn, moveOut ?? null, allowance ?? null,
      pricePerKwh ?? null, peakPricePerKwh ?? null, note ?? null, existing?.createdAt ?? at, at,
    );
    return this.findOne<EnergyIqBillingTenant>("energyiq_billing_tenants", projectId, id, mapTenant, "ENERGYIQ_BILLING_TENANT_NOT_FOUND")!;
  }

  /** Removes the tenant and their draft invoices. Issued and voided invoices stay, with their own copy of the name. */
  deleteTenant(projectId: string, tenantId: string): void {
    this.findOne("energyiq_billing_tenants", projectId, tenantId, mapTenant, "ENERGYIQ_BILLING_TENANT_NOT_FOUND");
    this.transaction(() => {
      this.db.prepare("DELETE FROM energyiq_billing_invoices WHERE project_id = ? AND tenant_id = ? AND status = 'draft'").run(projectId, tenantId);
      this.db.prepare("DELETE FROM energyiq_billing_tenants WHERE project_id = ? AND id = ?").run(projectId, tenantId);
    });
  }

  /** A month's invoices in the order they were prepared (newest month first without a month). */
  listInvoices(projectId: string, periodKey?: string): EnergyIqBillingInvoice[] {
    const rows = periodKey
      ? this.db.prepare("SELECT * FROM energyiq_billing_invoices WHERE project_id = ? AND period_key = ? ORDER BY rowid").all(projectId, periodKey)
      : this.db.prepare("SELECT * FROM energyiq_billing_invoices WHERE project_id = ? ORDER BY period_key DESC, rowid").all(projectId);
    return (rows as Array<Record<string, unknown>>).map(mapInvoice);
  }

  getInvoice(projectId: string, invoiceId: string): EnergyIqBillingInvoice {
    return this.findOne<EnergyIqBillingInvoice>("energyiq_billing_invoices", projectId, invoiceId, mapInvoice, "ENERGYIQ_BILLING_INVOICE_NOT_FOUND")!;
  }

  /**
   * Replaces the month's draft invoices with these. A tenant who already has an issued invoice for the month keeps it
   * and gets no new draft: void it first to prepare it again.
   */
  replaceDrafts(projectId: string, periodKey: string, drafts: EnergyIqBillingDraftInput[], now = new Date()): EnergyIqBillingInvoice[] {
    if (!/^\d{4}-\d{2}$/u.test(periodKey)) throw new Error("ENERGYIQ_BILLING_PERIOD_INVALID");
    const issued = new Set((this.db.prepare(
      "SELECT tenant_id FROM energyiq_billing_invoices WHERE project_id = ? AND period_key = ? AND status = 'issued'",
    ).all(projectId, periodKey) as Array<{ tenant_id: string }>).map((row) => row.tenant_id));
    const at = now.toISOString();
    this.transaction(() => {
      this.db.prepare("DELETE FROM energyiq_billing_invoices WHERE project_id = ? AND period_key = ? AND status = 'draft'").run(projectId, periodKey);
      const insert = this.db.prepare(`
        INSERT INTO energyiq_billing_invoices (id, project_id, tenant_id, period_key, period_from, period_to, status, currency, amount, details_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)
      `);
      for (const draft of drafts) {
        if (issued.has(draft.tenantId)) continue;
        insert.run(`billing-invoice-${randomUUID()}`, projectId, draft.tenantId, periodKey, draft.periodFrom, draft.periodTo, draft.currency,
          draft.amount, JSON.stringify(draft.details), at);
      }
    });
    return this.listInvoices(projectId, periodKey);
  }

  /** Gives a draft the site's next invoice number and an issue and due date. Issued invoices never change. */
  issueInvoice(projectId: string, invoiceId: string, userId: string, issueDate: string, now = new Date()): EnergyIqBillingInvoice {
    if (!DATE.test(issueDate)) throw new Error("ENERGYIQ_BILLING_DATE_INVALID");
    this.transaction(() => {
      const invoice = this.getInvoice(projectId, invoiceId);
      if (invoice.status !== "draft") throw new Error("ENERGYIQ_BILLING_INVOICE_NOT_DRAFT_CONFLICT");
      const settings = this.getSettings(projectId);
      if (!settings) throw new Error("ENERGYIQ_BILLING_SETTINGS_REQUIRED");
      const number = `${settings.invoicePrefix}${String(settings.nextInvoiceNumber).padStart(5, "0")}`;
      const due = new Date(`${issueDate}T00:00:00.000Z`);
      due.setUTCDate(due.getUTCDate() + settings.paymentTermsDays);
      this.db.prepare("UPDATE energyiq_billing_settings SET next_invoice_number = next_invoice_number + 1 WHERE project_id = ?").run(projectId);
      this.db.prepare(`
        UPDATE energyiq_billing_invoices
        SET status = 'issued', number = ?, issue_date = ?, due_date = ?, issued_at = ?, issued_by = ?
        WHERE project_id = ? AND id = ? AND status = 'draft'
      `).run(number, issueDate, due.toISOString().slice(0, 10), now.toISOString(), userId, projectId, invoiceId);
    });
    return this.getInvoice(projectId, invoiceId);
  }

  /** Marks an issued invoice void (its number stays used) or throws a draft away. */
  voidInvoice(projectId: string, invoiceId: string, userId: string, now = new Date()): void {
    const invoice = this.getInvoice(projectId, invoiceId);
    if (invoice.status === "void") return;
    if (invoice.status === "draft") {
      this.db.prepare("DELETE FROM energyiq_billing_invoices WHERE project_id = ? AND id = ?").run(projectId, invoiceId);
      return;
    }
    this.db.prepare("UPDATE energyiq_billing_invoices SET status = 'void', voided_at = ?, voided_by = ? WHERE project_id = ? AND id = ?")
      .run(now.toISOString(), userId, projectId, invoiceId);
  }

  /** Sites whose month's invoices are prepared automatically. */
  listMonthlyDraftProjects(): string[] {
    return (this.db.prepare("SELECT project_id FROM energyiq_billing_settings WHERE monthly_drafts = 1 ORDER BY project_id").all() as Array<{ project_id: string }>)
      .map((row) => row.project_id);
  }

  findRun(projectId: string, periodKey: string): { outcome: string; createdAt: string } | undefined {
    const row = this.db.prepare("SELECT outcome, created_at FROM energyiq_billing_runs WHERE project_id = ? AND period_key = ?").get(projectId, periodKey) as
      { outcome: string; created_at: string } | undefined;
    return row ? { outcome: row.outcome, createdAt: row.created_at } : undefined;
  }

  recordRun(projectId: string, periodKey: string, outcome: string, now = new Date()): void {
    this.db.prepare(`
      INSERT INTO energyiq_billing_runs (project_id, period_key, outcome, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (project_id, period_key) DO UPDATE SET outcome = excluded.outcome, created_at = excluded.created_at
    `).run(projectId, periodKey, outcome.slice(0, 200), now.toISOString());
  }

  private findOne<T>(table: string, projectId: string, id: string, map: (row: Record<string, unknown>) => T, notFound: string): T {
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE project_id = ? AND id = ?`).get(projectId, id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(notFound);
    return map(row);
  }

  private assertBelow(table: string, projectId: string, limit: number, code: string): void {
    const count = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ?`).get(projectId) as { count: number }).count);
    if (count >= limit) throw new Error(code);
  }

  private transaction(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

const text = (value: unknown, max: number, multiline = false): string | undefined => {
  if (typeof value !== "string") return undefined;
  const cleaned = (multiline ? value.replace(/\r\n?/gu, "\n") : value.replace(/\s+/gu, " ")).trim().slice(0, max);
  return cleaned || undefined;
};

const price = (value: unknown, code: string): number | undefined => {
  if (value === null || value === undefined || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100) throw new Error(code);
  return number;
};

const wholeNumber = (value: unknown, min: number, max: number, code: string): number => {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(code);
  return number;
};

const date = (value: unknown, code: string): string | undefined => {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !DATE.test(value) || new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value) {
    throw new Error(code);
  }
  return value;
};

const stringList = (value: unknown, max: number, code: string): string[] => {
  if (!Array.isArray(value) || value.length > max) throw new Error(code);
  const items = value.map((item) => typeof item === "string" ? item.trim() : "");
  if (items.some((item) => !item || item.length > 200)) throw new Error(code);
  return [...new Set(items)];
};

const parseJson = <T>(value: unknown): T | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
};

const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
const optionalNumber = (value: unknown): number | undefined => value === null || value === undefined ? undefined : Number(value);

const mapSettings = (row: Record<string, unknown>): EnergyIqBillingSettings => ({
  projectId: String(row.project_id),
  monthlyDrafts: Number(row.monthly_drafts) === 1,
  autoIssue: Number(row.auto_issue) === 1,
  currency: String(row.currency),
  pricePerKwh: Number(row.price_per_kwh),
  ...(optionalNumber(row.peak_price_per_kwh) !== undefined ? { peakPricePerKwh: Number(row.peak_price_per_kwh) } : {}),
  issuerName: String(row.issuer_name),
  issuerDetails: String(row.issuer_details ?? ""),
  ...(optionalString(row.logo_data_url) ? { logoDataUrl: String(row.logo_data_url) } : {}),
  invoicePrefix: String(row.invoice_prefix),
  nextInvoiceNumber: Number(row.next_invoice_number),
  paymentTermsDays: Number(row.payment_terms_days),
  ...(optionalString(row.payment_note) ? { paymentNote: String(row.payment_note) } : {}),
  ...(optionalString(row.updated_by) ? { updatedBy: String(row.updated_by) } : {}),
  ...(optionalString(row.updated_at) ? { updatedAt: String(row.updated_at) } : {}),
});

const mapRoom = (row: Record<string, unknown>): EnergyIqBillingRoom => ({
  id: String(row.id),
  projectId: String(row.project_id),
  name: String(row.name),
  beds: Number(row.beds),
  meterIds: parseJson<string[]>(row.meter_ids_json) ?? [],
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapCommonArea = (row: Record<string, unknown>): EnergyIqBillingCommonArea => ({
  id: String(row.id),
  projectId: String(row.project_id),
  name: String(row.name),
  meterIds: parseJson<string[]>(row.meter_ids_json) ?? [],
  roomIds: parseJson<string[]>(row.room_ids_json) ?? [],
  split: row.split === "per_room" ? "per_room" : "per_bed",
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapTenant = (row: Record<string, unknown>): EnergyIqBillingTenant => ({
  id: String(row.id),
  projectId: String(row.project_id),
  name: String(row.name),
  ...(optionalString(row.email) ? { email: String(row.email) } : {}),
  ...(optionalString(row.phone) ? { phone: String(row.phone) } : {}),
  roomId: String(row.room_id),
  beds: Number(row.beds),
  moveIn: String(row.move_in),
  ...(optionalString(row.move_out) ? { moveOut: String(row.move_out) } : {}),
  ...(optionalNumber(row.allowance_kwh) !== undefined ? { allowanceKwhPerMonth: Number(row.allowance_kwh) } : {}),
  ...(optionalNumber(row.price_per_kwh) !== undefined ? { pricePerKwh: Number(row.price_per_kwh) } : {}),
  ...(optionalNumber(row.peak_price_per_kwh) !== undefined ? { peakPricePerKwh: Number(row.peak_price_per_kwh) } : {}),
  ...(optionalString(row.note) ? { note: String(row.note) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapInvoice = (row: Record<string, unknown>): EnergyIqBillingInvoice => ({
  id: String(row.id),
  projectId: String(row.project_id),
  tenantId: String(row.tenant_id),
  periodKey: String(row.period_key),
  periodFrom: String(row.period_from),
  periodTo: String(row.period_to),
  status: row.status === "issued" || row.status === "void" ? row.status : "draft",
  ...(optionalString(row.number) ? { number: String(row.number) } : {}),
  ...(optionalString(row.issue_date) ? { issueDate: String(row.issue_date) } : {}),
  ...(optionalString(row.due_date) ? { dueDate: String(row.due_date) } : {}),
  currency: String(row.currency),
  amount: Number(row.amount),
  details: parseJson<Record<string, unknown>>(row.details_json) ?? {},
  createdAt: String(row.created_at),
  ...(optionalString(row.issued_at) ? { issuedAt: String(row.issued_at) } : {}),
  ...(optionalString(row.issued_by) ? { issuedBy: String(row.issued_by) } : {}),
  ...(optionalString(row.voided_at) ? { voidedAt: String(row.voided_at) } : {}),
  ...(optionalString(row.voided_by) ? { voidedBy: String(row.voided_by) } : {}),
});
