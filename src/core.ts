// The whole check for one file, whatever draws its pixels: find the codes (find.ts), then judge
// each one (rules/check.ts). node.ts and browser.ts supply the renderer and ZXing.
import { findCodes, type FindOptions, type ImageSource, type PageSource, type Reader } from "./find.js";
import { gradeCodes, type CodeReport } from "./rules/check.js";
import type { PrintProcess } from "./rules/print.js";

export type GradeOptions = FindOptions & {
  /** a picture's printed width in mm, when the file itself has no resolution */
  widthMm?: number;
  /** a picture's resolution in dpi, overriding what the file says */
  dpi?: number;
  /** the print process, for the bar width reduction note */
  process?: PrintProcess;
  /** compare the digits printed under EAN/UPC codes with what they encode (PDF text layer); default true */
  hri?: boolean;
};

export type FileReport = {
  kind: "pdf" | "image";
  pages: number;
  /** pages left out by the default page cap, when it applied */
  skippedPages?: number;
  /** whether sizes could be measured (a PDF always; a picture with a resolution or a given width) */
  sized: boolean;
  codes: CodeReport[];
};

export async function gradeSource(src: PageSource | ImageSource, read: Reader, o: GradeOptions = {}): Promise<FileReport> {
  const { codes, texts, skippedPages } = await findCodes(src, read, o);
  const reports = gradeCodes(codes, {
    process: o.process ?? null,
    unsizedHint: "The file has no print size: pass its printed width (--width <mm>) or resolution (--dpi) to measure the code's size.",
  }, { texts: o.hri === false ? new Map() : texts });
  // in reading order: page, then top to bottom, then left to right
  reports.sort((a, b) => a.page - b.page || (Math.abs(a.box.y - b.box.y) > 0.02 ? a.box.y - b.box.y : a.box.x - b.box.x));
  return { kind: src.kind, pages: src.kind === "pdf" ? src.pageCount : 1, ...(skippedPages ? { skippedPages } : {}), sized: src.kind === "pdf" || !!src.pxPerMm, codes: reports };
}

/** Pixels per mm for a picture: a given width wins, then a given dpi, then the file's own. */
export function imageScale(widthPx: number, fileDpi: number | null, o: GradeOptions): number | null {
  if (o.widthMm && o.widthMm > 0) return widthPx / o.widthMm;
  const dpi = o.dpi && o.dpi > 0 ? o.dpi : fileDpi;
  return dpi ? dpi / 25.4 : null;
}

/** An SVG's printed size from its width and height attributes (or viewBox, as CSS pixels), in mm. */
export function svgSizeMm(svg: string): { w: number; h: number } | null {
  const tag = svg.match(/<svg\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const attr = (k: string) => tag.match(new RegExp(`\\s${k}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1];
  const unit: Record<string, number> = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, "": 25.4 / 96 };
  const len = (v?: string) => { const m = v?.trim().match(/^([\d.]+)\s*(mm|cm|in|pt|pc|px)?$/i); return m ? Number(m[1]) * unit[(m[2] ?? "").toLowerCase()]! : null; };
  let w = len(attr("width")), h = len(attr("height"));
  const vb = attr("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if ((!w || !h) && vb?.length === 4) {
    if (w && !h) h = (w * vb[3]!) / vb[2]!;
    else if (h && !w) w = (h * vb[2]!) / vb[3]!;
    else { w = vb[2]! * unit.px!; h = vb[3]! * unit.px!; }
  }
  return w && h ? { w, h } : null;
}

/** How many pixels a millimetre to draw an SVG at: 600 dpi, capped at 25 megapixels. */
export function svgPxPerMm(mm: { w: number; h: number }): number {
  const k = 600 / 25.4;
  return Math.min(k, Math.sqrt(25e6 / (mm.w * mm.h)));
}

/**
 * The SVG with its root size set to w × h pixels, so it is rasterised at that size rather than
 * drawn small and scaled up. Without a viewBox, one is added from the size it had (in CSS pixels).
 */
export function svgAtSize(svg: string, w: number, h: number, mm: { w: number; h: number } | null): string {
  return svg.replace(/<svg\b[^>]*>/i, (tag) => {
    let t = tag.replace(/\s(width|height)\s*=\s*["'][^"']*["']/gi, "");
    if (!/\sviewBox\s*=/i.test(t) && mm) t = t.replace(/<svg/i, `<svg viewBox="0 0 ${(mm.w * 96) / 25.4} ${(mm.h * 96) / 25.4}"`);
    return t.replace(/<svg/i, `<svg width="${w}" height="${h}" preserveAspectRatio="none"`);
  });
}
