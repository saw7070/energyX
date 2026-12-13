import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Fonts for EnergyX PDFs (the portfolio report and tenant invoices).
 *
 * Text is drawn in the PDF's built-in Helvetica, which has Western European characters only. Text that holds Chinese
 * (or Japanese kana) is drawn whole in Noto Sans SC instead, bundled in apps/api/assets/fonts under the SIL Open Font
 * License. It has Latin letters too, so a Chinese name and the words around it stay in one font. pdfkit reads the font
 * only for a PDF that uses it, and embeds just the characters that PDF needs.
 *
 * Anything neither font can draw (Korean, Tamil, emoji…) becomes "?" rather than a broken glyph. If the font files
 * are missing, Chinese becomes "?" too, as it did before the font was bundled, instead of the PDF failing.
 */

export type PdfFace = "helvetica" | "chinese";

const FONT_DIR = fileURLToPath(new URL("../../assets/fonts/", import.meta.url));
const CHINESE_FILES = { regular: `${FONT_DIR}NotoSansSC-Regular.otf`, bold: `${FONT_DIR}NotoSansSC-Bold.otf` };
const CHINESE_NAMES = { regular: "EnergyX-NotoSansSC", bold: "EnergyX-NotoSansSC-Bold" };

let chineseFontOnDisk: boolean | undefined;

/** Whether the bundled Chinese font is there; checked once. */
export const hasChineseFont = (): boolean => {
  chineseFontOnDisk ??= existsSync(CHINESE_FILES.regular) && existsSync(CHINESE_FILES.bold);
  return chineseFontOnDisk;
};

/** Lets the document use the Chinese font by name. Registering reads nothing: pdfkit opens the file on first use. */
export const registerPdfFonts = (doc: PDFKit.PDFDocument): void => {
  if (!hasChineseFont()) return;
  doc.registerFont(CHINESE_NAMES.regular, CHINESE_FILES.regular);
  doc.registerFont(CHINESE_NAMES.bold, CHINESE_FILES.bold);
};

/** Characters the built-in fonts' WinAnsi encoding has beyond Latin-1 (curly quotes, dashes, euro and so on). */
const WIN_ANSI_EXTRAS = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
/** The WinAnsi characters Noto Sans SC lacks; they show as "?" in text drawn in it. */
const MISSING_FROM_CHINESE = new Set("ˆŠŽ˜šžŸ");
/**
 * Unicode blocks Noto Sans SC covers (checked glyph by glyph; a handful of rare code points in them are still
 * missing): CJK radicals, symbols and punctuation, kana, bopomofo, enclosed and compatibility forms, the ideographs
 * with extension A, vertical forms and full-width forms. Not Hangul, and not the rare extension B ideographs.
 */
const CHINESE_BLOCKS: ReadonlyArray<readonly [number, number]> = [
  [0x2e80, 0x2fdf],
  [0x3000, 0x312f],
  [0x31a0, 0x31bf],
  [0x31f0, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xffef],
];

const isWinAnsi = (code: number, char: string): boolean =>
  (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRAS.has(char);
const isChinese = (code: number): boolean => CHINESE_BLOCKS.some(([from, to]) => code >= from && code <= to);
const hasChinese = (value: string): boolean => {
  for (const char of value) if (isChinese(char.codePointAt(0) ?? 0)) return true;
  return false;
};

/**
 * Keeps what the PDF's fonts can draw: Western European characters always, and Chinese when the Chinese font is
 * bundled. Line breaks and tabs become spaces; anything else becomes "?".
 */
export const pdfText = (value: string): string => {
  const chinese = hasChineseFont();
  let text = "";
  for (const char of value.normalize("NFC")) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d) text += " ";
    else if (isWinAnsi(code, char) || (chinese && isChinese(code))) text += char;
    else text += "?";
  }
  return text;
};

/** The face to draw `value` in: Chinese when it holds a character only that font has, and the font is bundled. */
export const pdfFace = (value: string): PdfFace => (hasChineseFont() && hasChinese(value) ? "chinese" : "helvetica");

/** The pdfkit font name for a face and weight. */
export const pdfFont = (face: PdfFace, bold = false): string => {
  if (face === "chinese") return bold ? CHINESE_NAMES.bold : CHINESE_NAMES.regular;
  return bold ? "Helvetica-Bold" : "Helvetica";
};

/**
 * pdfkit places text by the top of its line, with the baseline one ascent below: 0.718 of the size in Helvetica but
 * 1.16 in Noto Sans SC. Text in the Chinese face is raised by the difference, so it shares a baseline with Helvetica
 * text placed at the same top (a name and its figures on one table row).
 */
const BASELINE_DROP: Record<PdfFace, number> = { helvetica: 0, chinese: 1.16 - 0.718 };

/** How far to raise text drawn in `face` at `size` points so it lines up with Helvetica placed at the same top. */
export const pdfRaise = (face: PdfFace, size: number): number => BASELINE_DROP[face] * size;

/** `value` ready to draw in `face`: the few Western characters Noto Sans SC lacks become "?". */
export const pdfTextFor = (value: string, face: PdfFace): string => {
  if (face === "helvetica") return value;
  let text = "";
  for (const char of value) text += MISSING_FROM_CHINESE.has(char) ? "?" : char;
  return text;
};
