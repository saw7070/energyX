import PDFDocument from "pdfkit";
import type { EnergyIqBillingInvoice } from "@datafoundry/metadata";

import type { BillingInvoiceDetails } from "./energy-billing.js";
import { pdfFace, pdfFont, pdfRaise, pdfText, pdfTextFor, registerPdfFonts } from "./energy-pdf-fonts.js";

/**
 * Tenant invoices as A4 PDFs: the issuer's logo and details, who is billed and for which days, their share of the
 * room and of any common areas, the free allowance, what is charged at which price, and the total. A draft or void
 * invoice is marked across the page. Several invoices can go in one PDF, one per page.
 *
 * Like the portfolio report, text is drawn in Helvetica, or in the bundled Chinese font when it holds Chinese
 * (energy-pdf-fonts.ts), and every name goes through pdfText().
 */

const MARGIN = 48;
const PAGE_WIDTH = 595.28;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const COLOR = { ink: "#101828", muted: "#667085", line: "#D0D5DD", band: "#1F4D3A", soft: "#EEF6F1", mark: "#E4E7EC" };
const COLUMNS = { description: 250, kwh: 80, price: 80, amount: CONTENT_WIDTH - 250 - 80 - 80 };

export type BillingPdfIssuer = { logoDataUrl?: string };

export const renderBillingInvoicesPdf = async (invoices: readonly EnergyIqBillingInvoice[], issuer: BillingPdfIssuer = {}): Promise<Buffer> => {
  if (invoices.length === 0) throw new Error("ENERGYIQ_BILLING_INVOICE_NOT_FOUND");
  const doc = new PDFDocument({
    size: "A4",
    margin: MARGIN,
    autoFirstPage: false,
    info: { Title: invoices.length === 1 ? `Invoice ${invoices[0]!.number ?? "(draft)"}` : "Invoices", Author: "EnergyX" },
  });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  registerPdfFonts(doc);
  const logo = logoBuffer(issuer.logoDataUrl);
  for (const invoice of invoices) {
    doc.addPage();
    drawInvoice(doc, invoice, logo);
  }
  doc.end();
  return finished;
};

/** e.g. "Invoice-SR-00012.pdf", or "Invoices-2026-11.pdf" for a month: ASCII only, safe in a download header. */
export const billingPdfFileName = (input: { invoice?: EnergyIqBillingInvoice; monthKey?: string }): string => {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "") || "draft";
  if (input.invoice) return `Invoice-${safe(input.invoice.number ?? `draft-${input.invoice.periodKey}`)}.pdf`;
  return `Invoices-${safe(input.monthKey ?? "month")}.pdf`;
};

const drawInvoice = (doc: PDFKit.PDFDocument, invoice: EnergyIqBillingInvoice, logo: Buffer | undefined): void => {
  const details = invoice.details as unknown as BillingInvoiceDetails;
  const bill = details.bill;
  const money = (value: number) => `${invoice.currency} ${number(value, 2)}`;
  let y = MARGIN;

  if (invoice.status !== "issued") watermark(doc, invoice.status === "void" ? "VOID" : "DRAFT");

  // Issuer: logo, name and details on the left; the invoice's own details on the right.
  if (logo) {
    try {
      doc.image(logo, MARGIN, y, { fit: [150, 56] });
      y += 64;
    } catch {
      // A logo pdfkit cannot read is left out rather than failing the invoice.
    }
  }
  text(doc, details.issuer.name, MARGIN, y, { size: 12, bold: true, width: 280 });
  let issuerY = y + 16;
  for (const line of details.issuer.details.split("\n").filter(Boolean).slice(0, 6)) {
    text(doc, line, MARGIN, issuerY, { size: 9, color: COLOR.muted, width: 280 });
    issuerY += 12;
  }
  const right = MARGIN + CONTENT_WIDTH - 220;
  text(doc, invoice.status === "void" ? "Invoice (void)" : "Invoice", right, MARGIN, { size: 22, bold: true, width: 220, align: "right", color: COLOR.band });
  const meta: Array<[string, string]> = [
    ["Number", invoice.number ?? "Draft: not issued yet"],
    ["Date", invoice.issueDate ? longDate(invoice.issueDate) : "-"],
    ["Due", invoice.dueDate ? longDate(invoice.dueDate) : "-"],
    ["Site", details.siteName],
  ];
  let metaY = MARGIN + 32;
  for (const [label, value] of meta) {
    text(doc, label, right, metaY, { size: 9, color: COLOR.muted, width: 70 });
    text(doc, value, right + 70, metaY, { size: 9, width: 150, align: "right" });
    metaY += 13;
  }
  y = Math.max(issuerY, metaY) + 18;

  // Who is billed, and for which days.
  doc.rect(MARGIN, y, CONTENT_WIDTH, 64).fill(COLOR.soft);
  text(doc, "Bill to", MARGIN + 12, y + 10, { size: 8, color: COLOR.muted, width: 200 });
  text(doc, details.tenant.name, MARGIN + 12, y + 22, { size: 11, bold: true, width: 260 });
  const contact = [details.tenant.email, details.tenant.phone].filter(Boolean).join("  ·  ");
  text(doc, `${details.tenant.roomName}${details.tenant.beds > 1 ? ` (${details.tenant.beds} beds)` : ""}${contact ? `  ·  ${contact}` : ""}`,
    MARGIN + 12, y + 38, { size: 9, color: COLOR.muted, width: 300 });
  text(doc, "Electricity used", MARGIN + CONTENT_WIDTH - 232, y + 10, { size: 8, color: COLOR.muted, width: 220, align: "right" });
  text(doc, `${shortDate(bill.from)} to ${longDate(bill.to)}`, MARGIN + CONTENT_WIDTH - 232, y + 22, { size: 11, bold: true, width: 220, align: "right" });
  text(doc, `${bill.days} ${bill.days === 1 ? "day" : "days"}${bill.finalBill ? "  ·  Final bill" : ""}`, MARGIN + CONTENT_WIDTH - 232, y + 38,
    { size: 9, color: COLOR.muted, width: 220, align: "right" });
  y += 84;

  // The charges.
  const header = (label: string, x: number, width: number, align: "left" | "right") =>
    text(doc, label, x, y, { size: 8, color: COLOR.muted, width, align });
  let x = MARGIN;
  header("Description", x, COLUMNS.description, "left");
  header("kWh", (x += COLUMNS.description), COLUMNS.kwh, "right");
  header("Price per kWh", (x += COLUMNS.kwh), COLUMNS.price, "right");
  header("Amount", (x += COLUMNS.price), COLUMNS.amount, "right");
  y += 14;
  doc.moveTo(MARGIN, y).lineTo(MARGIN + CONTENT_WIDTH, y).lineWidth(0.6).strokeColor(COLOR.line).stroke();
  y += 8;
  const row = (description: string, kwh: string, price: string, amount: string, bold = false) => {
    let cursor = MARGIN;
    text(doc, description, cursor, y, { size: 10, bold, width: COLUMNS.description - 8 });
    text(doc, kwh, (cursor += COLUMNS.description), y, { size: 10, bold, width: COLUMNS.kwh, align: "right" });
    text(doc, price, (cursor += COLUMNS.kwh), y, { size: 10, bold, width: COLUMNS.price, align: "right" });
    text(doc, amount, (cursor += COLUMNS.price), y, { size: 10, bold, width: COLUMNS.amount, align: "right" });
    y += 18;
  };
  const total = (kwh: { peak: number; offPeak: number }) => kwh.peak + kwh.offPeak;
  row(`${details.tenant.roomName}: your share`, number(total(bill.roomKwh), 2), "", "");
  for (const area of bill.commonAreas) row(`${area.name} (shared): your share`, number(total(area.kwh), 2), "", "");
  if (bill.allowanceKwh > 0) row("Free allowance", `-${number(bill.allowanceKwh, 2)}`, "", "");
  if (bill.rate.kind === "time_of_day") {
    row("Peak use charged", number(bill.chargeableKwh.peak, 2), price(invoice.currency, bill.rate.peakPricePerKwh), money(bill.peakAmount));
    row("Off-peak use charged", number(bill.chargeableKwh.offPeak, 2), price(invoice.currency, bill.rate.offPeakPricePerKwh), money(bill.offPeakAmount));
  } else {
    row("Electricity charged", number(total(bill.chargeableKwh), 2), price(invoice.currency, bill.rate.pricePerKwh), money(bill.amount));
  }
  y += 2;
  doc.moveTo(MARGIN, y).lineTo(MARGIN + CONTENT_WIDTH, y).lineWidth(0.6).strokeColor(COLOR.line).stroke();
  y += 10;
  row("Total due", "", "", money(bill.amount), true);
  y += 14;

  // Notes.
  const notes: string[] = [];
  if (bill.commonAreas.length > 0) notes.push("Shared areas are split each day between the tenants living there that day.");
  if (bill.rate.kind === "time_of_day" && details.peakWindows.length > 0) notes.push(`Peak hours: ${peakHoursText(details.peakWindows)}.`);
  if (bill.rate.kind === "time_of_day" && details.holidaysOffPeak) {
    const holidays = details.offPeakHolidays ?? [];
    notes.push(`Public holidays are off-peak all day${holidays.length ? ` (on this bill: ${holidays.map(shortDate).join(", ")})` : ""}.`);
  }
  const estimated = new Set(details.readingIssues.flatMap((issue) => issue.estimatedDays));
  const missing = new Set(details.readingIssues.flatMap((issue) => issue.missingDays));
  if (estimated.size > 0) notes.push(`Use on ${estimated.size} ${estimated.size === 1 ? "day" : "days"} is estimated: the meter was offline and its total was spread over the time it missed.`);
  if (missing.size > 0) notes.push(`No readings came in on ${missing.size} ${missing.size === 1 ? "day" : "days"}, so no use is charged for ${missing.size === 1 ? "it" : "them"}.`);
  if (details.paymentNote) notes.push(details.paymentNote);
  for (const note of notes) {
    const shown = pdfText(note);
    const face = pdfFace(shown);
    const height = doc.font(pdfFont(face)).fontSize(9).heightOfString(pdfTextFor(shown, face), { width: CONTENT_WIDTH });
    text(doc, note, MARGIN, y, { size: 9, color: COLOR.muted, width: CONTENT_WIDTH, wrap: true });
    y += height + 6;
  }

  text(doc, "Prepared with EnergyX from the site's meter readings.", MARGIN, 842 - MARGIN - 10, { size: 8, color: COLOR.muted, width: CONTENT_WIDTH, align: "center" });
};

const watermark = (doc: PDFKit.PDFDocument, label: string): void => {
  doc.save();
  doc.rotate(-30, { origin: [PAGE_WIDTH / 2, 420] });
  doc.font("Helvetica-Bold").fontSize(110).fillColor(COLOR.mark)
    .text(label, 0, 360, { width: PAGE_WIDTH, align: "center", lineBreak: false });
  doc.restore();
};

const text = (
  doc: PDFKit.PDFDocument,
  value: string,
  x: number,
  y: number,
  options: { size: number; bold?: boolean; color?: string; width: number; align?: "left" | "right" | "center"; wrap?: boolean },
): void => {
  const shown = pdfText(value);
  const face = pdfFace(shown);
  doc.font(pdfFont(face, options.bold)).fontSize(options.size).fillColor(options.color ?? COLOR.ink)
    .text(pdfTextFor(shown, face), x, y - pdfRaise(face, options.size), {
      width: options.width,
      align: options.align ?? "left",
      ...(options.wrap ? {} : { lineBreak: false, ellipsis: true, height: options.size * 1.3 }),
    });
};

const logoBuffer = (dataUrl: string | undefined): Buffer | undefined => {
  const match = dataUrl ? /^data:image\/(?:png|jpeg);base64,(.+)$/u.exec(dataUrl) : null;
  return match ? Buffer.from(match[1]!, "base64") : undefined;
};

const number = (value: number, digits: number): string =>
  new Intl.NumberFormat("en-SG", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
const price = (currency: string, value: number): string =>
  `${currency} ${new Intl.NumberFormat("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(value)}`;
const longDate = (value: string): string =>
  new Date(`${value}T00:00:00.000Z`).toLocaleDateString("en-SG", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
const shortDate = (value: string): string =>
  new Date(`${value}T00:00:00.000Z`).toLocaleDateString("en-SG", { timeZone: "UTC", day: "numeric", month: "short" });

const DAY_NAMES: Record<string, string> = {
  monday: "Mon", tuesday: "Tue", wednesday: "Wed", thursday: "Thu", friday: "Fri", saturday: "Sat", sunday: "Sun",
};
const peakHoursText = (windows: BillingInvoiceDetails["peakWindows"]): string =>
  windows.map((window) => `${window.days.map((day) => DAY_NAMES[day] ?? day).join(", ")} ${window.from}-${window.to}`).join("; ");
