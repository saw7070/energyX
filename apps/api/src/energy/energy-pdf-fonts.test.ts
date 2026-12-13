import PDFDocument from "pdfkit";
import { getDocumentProxy } from "unpdf";
import { afterEach, describe, expect, it, vi } from "vitest";

import { hasChineseFont, pdfFace, pdfFont, pdfRaise, pdfText, pdfTextFor, registerPdfFonts } from "./energy-pdf-fonts.js";

/** The baseline (PDF y) of each text run on the first page, by its text. */
const baselines = async (draw: (doc: PDFKit.PDFDocument) => void): Promise<Map<string, number>> => {
  const doc = new PDFDocument({ size: "A4", margin: 0 });
  registerPdfFonts(doc);
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
  });
  draw(doc);
  doc.end();
  const page = await (await getDocumentProxy(new Uint8Array(await finished))).getPage(1);
  const { items } = await page.getTextContent();
  const runs = items as ReadonlyArray<{ str?: string; transform?: number[] }>;
  return new Map(runs.flatMap((item) => (item.str?.trim() && item.transform ? [[item.str.trim(), item.transform[5]!] as const] : [])));
};

describe("PDF fonts", () => {
  it("finds the bundled Chinese font", () => {
    expect(hasChineseFont()).toBe(true);
  });

  it("draws text in Helvetica unless it holds Chinese", () => {
    expect(pdfFace("Raffles Place HQ – O’Brien")).toBe("helvetica");
    expect(pdfFace("吉隆坡 Office")).toBe("chinese");
    expect(pdfFace("Room 12-04 · 陈伟明")).toBe("chinese");
    expect(pdfFace("サクラ Hostel")).toBe("chinese");
    expect(pdfFont("helvetica", true)).toBe("Helvetica-Bold");
    expect(pdfFont("chinese")).not.toBe(pdfFont("chinese", true));
  });

  it("keeps Chinese and Western text and marks what neither font has", () => {
    expect(pdfText("林美玲 (Room 3, 黃志強)")).toBe("林美玲 (Room 3, 黃志強)");
    expect(pdfText("서울 Office")).toBe("?? Office");
    expect(pdfText("Tamil தமிழ்")).toBe("Tamil ?????");
  });

  it("raises Chinese text onto the baseline of Helvetica text placed at the same top", async () => {
    const lines = await baselines((doc) => {
      for (const [size, latin, chinese] of [[8, "Room8", "房间八"], [12, "Room12", "房间十二"]] as const) {
        const top = size * 10;
        doc.font(pdfFont("helvetica")).fontSize(size).text(latin, 50, top, { lineBreak: false });
        doc.font(pdfFont("chinese")).fontSize(size).text(chinese, 200, top - pdfRaise("chinese", size), { lineBreak: false });
      }
    });
    expect(lines.get("房间八")).toBeCloseTo(lines.get("Room8")!, 1);
    expect(lines.get("房间十二")).toBeCloseTo(lines.get("Room12")!, 1);
    expect(pdfRaise("helvetica", 12)).toBe(0);
  });

  it("marks the few Western letters the Chinese font lacks only in text drawn in it", () => {
    expect(pdfTextFor("Škoda 吉隆坡", "chinese")).toBe("?koda 吉隆坡");
    expect(pdfTextFor("Škoda", "helvetica")).toBe("Škoda");
  });
});

describe("PDF fonts without the bundled font", () => {
  afterEach(() => {
    vi.doUnmock("node:fs");
    vi.resetModules();
  });

  it("falls back to Helvetica and marks Chinese, as before the font was bundled", async () => {
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:fs")>()), existsSync: () => false }));
    const fonts = await import("./energy-pdf-fonts.js");
    expect(fonts.hasChineseFont()).toBe(false);
    expect(fonts.pdfText("吉隆坡 Office")).toBe("??? Office");
    expect(fonts.pdfFace("吉隆坡 Office")).toBe("helvetica");
  });
});
