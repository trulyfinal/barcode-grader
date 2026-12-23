// Finding the codes on a page, and drawing each one again at print resolution.
//
// A barcode at 100% has under two pixels a module at 150 dpi, so whether ZXing finds it depends on
// how its bars fall on the pixel grid. Every page is searched on several grids (DETECT_PASSES) and
// what any of them finds is kept once. Each code is then drawn again from the original at about ten
// pixels a module (only that region, so a poster costs no more than a label), read again there for
// exact corners, and handed to the rules (rules/check.ts) with its close-up.
//
// Nothing here touches the file system or a canvas: a PageSource draws pixels (node.ts uses pdf.js
// with @napi-rs/canvas, browser.ts uses pdf.js with a browser canvas) and a Reader runs ZXing.
import type { CloseUpCode } from "./rules/check.js";
import type { Pt } from "./rules/measure.js";
import type { PageText } from "./rules/types.js";

export type RGBA = { data: Uint8ClampedArray; width: number; height: number };
export type Region = { x0: number; y0: number; x1: number; y1: number };

/** A document's pages, drawn on demand. Units are PDF points; pixels are `scale` per point. */
export interface PageSource {
  kind: "pdf";
  pageCount: number;
  size(page: number): Promise<{ w: number; h: number }>;
  /**
   * The region drawn at `scale` pixels a point, on white. The picture's top-left pixel is page pixel
   * (floor(x0 * scale), floor(y0 * scale)); `shift` moves the drawing by that many pixels (another pixel phase).
   */
  render(page: number, scale: number, region: Region, shift?: number): Promise<RGBA>;
  text?(page: number): Promise<PageText | null>;
}

/** A picture: its own pixels are the close-ups; `pxPerMm` from its resolution or a printed width. */
export type ImageSource = { kind: "image"; image: RGBA; pxPerMm: number | null; camera?: boolean };

/** What ZXing reports for one symbol, corners top-left, top-right, bottom-right, bottom-left. */
export type Detection = {
  format: string; text: string; corners: Pt[]; stacked?: boolean; version: number | null;
  /** rows and columns of modules, where ZXing states them (Data Matrix, rMQR) */
  grid?: { cols: number; rows: number };
  /** the digits of an EAN-2 or EAN-5 add-on read beside an EAN/UPC */
  addOn?: string;
  ecLevel: string | null; gs1: boolean; identifier: string; inverted: boolean; error?: string; look?: string;
};
/** ZXing on a picture; `binarizer: "FixedThreshold"` reads it with one fixed black/white threshold. */
export type Reader = (img: RGBA, o?: { binarizer?: "FixedThreshold" }) => Promise<Detection[]>;

const DETECT_DPI = 150;
const DETECT_PASSES: { dpi: number; shift: number; maxPixels?: number }[] = [{ dpi: 150, shift: 0 }, { dpi: 150, shift: 0.5 }, { dpi: 200, shift: 0.25 }, { dpi: 300, shift: 0.25, maxPixels: 60e6 }];
const MAX_SIDE = 3600; // close-up long edge, pixels
const MAX_CODES = 24;

// modules from the first bar to the last (linear); quiet zone each side in modules
// GS1 DataBar (ISO/IEC 24724): Omnidirectional 96X wide, Limited 79X, no quiet zone beyond the guards
const LINEAR: Record<string, [number, number]> = { UPCA: [95, 9], EAN13: [95, 11], EAN8: [67, 7], UPCE: [51, 9], ITF14: [142, 10], ITF: [142, 10], Code128: [100, 10], Code39: [100, 10], DataBar: [96, 1], DataBarLimited: [79, 1], DataBarExpanded: [200, 1] };
const MATRIX = new Set(["QRCode", "MicroQRCode", "RMQRCode", "DataMatrix", "Aztec", "PDF417", "MaxiCode"]);

/** One name per symbology, whatever the ZXing version calls it. */
export function normFormat(f: string): string {
  const s = String(f ?? "").replace(/[\s-]/g, "");
  const map: Record<string, string> = {
    QRCodeModel2: "QRCode", rMQRCode: "RMQRCode", AztecCode: "Aztec", ISBN: "EAN13",
    DataBarOmni: "DataBar", DataBarStk: "DataBar", DataBarStkOmni: "DataBar", DataBarStacked: "DataBar", DataBarStackedOmni: "DataBar",
    DataBarLtd: "DataBarLimited", DataBarExp: "DataBarExpanded", DataBarExpStk: "DataBarExpanded", DataBarExpandedStacked: "DataBarExpanded",
  };
  return map[s] ?? s;
}

const span = (c: Pt[]) => Math.hypot(c[1]!.x - c[0]!.x, c[1]!.y - c[0]!.y);
const boxOf = (c: Pt[]) => ({ x0: Math.min(...c.map((p) => p.x)), y0: Math.min(...c.map((p) => p.y)), x1: Math.max(...c.map((p) => p.x)), y1: Math.max(...c.map((p) => p.y)) });
/** Two sightings of one code: overlapping boxes, or (a linear code read on different scan lines) side by side within its width. */
const sameCode = (a: Pt[], b: Pt[], sameText: boolean) => {
  const A = boxOf(a), B = boxOf(b);
  // the same value printed twice the other way up (a carton's top and bottom) is two codes
  const dot = (a[1]!.x - a[0]!.x) * (b[1]!.x - b[0]!.x) + (a[1]!.y - a[0]!.y) * (b[1]!.y - b[0]!.y);
  const w = sameText && dot > 0 ? Math.max(A.x1 - A.x0, B.x1 - B.x0) : 0;
  return A.x0 < B.x1 && B.x0 < A.x1 && A.y0 < B.y1 + w && B.y0 < A.y1 + w;
};
const near = (a: Pt[], b: Pt[]) => { const A = boxOf(a), B = boxOf(b); return A.x0 < B.x1 && B.x0 < A.x1 && A.y0 < B.y1 && B.y0 < A.y1; };

/** One symbol whatever ZXing called it: an EAN-13 starting with 0 is a UPC-A, and a misread can swap them. */
export const family = (format: string) => (/^(EAN13|UPCA|EAN8|UPCE)$/.test(format) ? "UPCEAN" : format);

/** How much page to take around a code, and its X in page units. */
function plan(f: Detection, unitsCorners: Pt[], page: { w: number; h: number }) {
  const matrix = MATRIX.has(f.format);
  const lin = LINEAR[f.format];
  // modules across: QR from its version, Data Matrix and rMQR from the size ZXing states, else a guess for planning the close-up
  const modules = matrix ? (f.format === "QRCode" && f.version ? 17 + 4 * f.version : f.grid ? f.grid.cols : 25) : lin?.[0] ?? 100;
  const needQ = matrix ? 4 : lin?.[1] ?? 10;
  const s = span(unitsCorners), xUnits = s / modules;
  const margin = matrix ? (needQ + 6) * xUnits : Math.max((needQ + 6) * xUnits, s * 0.12);
  const extra = matrix ? 0 : Math.max(s * 0.15, 5 * xUnits);
  const b0 = boxOf(unitsCorners);
  // ZXing's box for a linear code spans the scan lines it decoded, which can be a thin band: take
  // the bars' full height (up to 0.8 of the symbol's width, the GS1 shape) so the close-up holds
  // whole bars and the digits under them
  // (a stacked DataBar's reported box can hold only some of its rows: take its width again each way)
  const tall = matrix ? 0 : f.stacked ? 2 * (b0.x1 - b0.x0) : Math.max(0, s * 0.8 - (b0.y1 - b0.y0));
  const b = { x0: b0.x0, x1: b0.x1, y0: b0.y0 - tall / 2, y1: b0.y1 + tall / 2 };
  const r = { x0: Math.max(0, b.x0 - margin - extra), y0: Math.max(0, b.y0 - margin - extra), x1: Math.min(page.w, b.x1 + margin + extra), y1: Math.min(page.h, b.y1 + margin + extra) };
  return { r, xUnits, modules, edge: { left: r.x0 <= 0.01, top: r.y0 <= 0.01, right: r.x1 >= page.w - 0.01, bottom: r.y1 >= page.h - 0.01 } };
}

/**
 * A detection that can be a code. ZXing also "finds" QR, Data Matrix and rMQR in type and logos
 * and reports them with a failed error correction: those never decoded and say nothing. An
 * EAN/UPC/ITF whose bars decoded with only a wrong check digit stays (rules/evidence.ts re-checks it).
 */
export function worthReporting(f: Detection): boolean {
  if (!f.error) return true;
  if (MATRIX.has(f.format)) return false;
  return /checksum/i.test(f.error) && /^(EAN13|UPCA|EAN8|UPCE|ITF|ITF14)$/.test(f.format);
}

/**
 * Other looks at the same picture, for codes the plain one hides from ZXing: light bars on a dark
 * panel (inverted), black bars on red, orange or magenta (the red channel, what a till's red light
 * sees), black bars on or crowded by a dark panel (only near-black ink stays dark), and the
 * picture cut at one fixed threshold (bars thickened by heavy ink spread, which ZXing's adaptive
 * threshold reads as a dark blur).
 */
export const LOOKS = ["inverted", "red", "dark", "threshold"] as const;
type Look = (typeof LOOKS)[number];
export function lookAt(img: RGBA, look: Look): RGBA {
  if (look === "threshold") return img;
  const d = img.data, out = new Uint8ClampedArray(d.length);
  for (let i = 0; i < d.length; i += 4) {
    let r: number, g: number, b: number;
    if (look === "inverted") { r = 255 - d[i]!; g = 255 - d[i + 1]!; b = 255 - d[i + 2]!; }
    else if (look === "red") r = g = b = d[i]!;
    else r = g = b = d[i]! >= 48 || d[i + 1]! >= 48 || d[i + 2]! >= 48 ? 255 : 0;
    out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = 255;
  }
  return { data: out, width: img.width, height: img.height };
}

const readLook = (img: RGBA, l: Look, read: Reader) => read(lookAt(img, l), l === "threshold" ? { binarizer: "FixedThreshold" } : undefined);

/**
 * Two sightings of one linear code (ZXing reads it on separate scan lines and reports each as a
 * thin band): one box across both, along the first one's bars, so the close-up holds whole bars.
 */
function merged(a: Pt[], b: Pt[]): Pt[] {
  const [tl, tr, , bl] = a as [Pt, Pt, Pt, Pt];
  const ux = tr.x - tl.x, uy = tr.y - tl.y, ul = Math.hypot(ux, uy) || 1;
  // down the bars: perpendicular to the scan line, on the bottom-left side
  let vx = -uy / ul, vy = ux / ul;
  if ((bl.x - tl.x) * vx + (bl.y - tl.y) * vy < 0) { vx = -vx; vy = -vy; }
  const along = [...a, ...b].map((p) => (p.x - tl.x) * vx + (p.y - tl.y) * vy);
  const lo = Math.min(...along), hi = Math.max(...along);
  return [{ x: tl.x + vx * lo, y: tl.y + vy * lo }, { x: tr.x + vx * lo, y: tr.y + vy * lo }, { x: tr.x + vx * hi, y: tr.y + vy * hi }, { x: tl.x + vx * hi, y: tl.y + vy * hi }];
}
const thin = (c: Pt[]) => Math.hypot(c[3]!.x - c[0]!.x, c[3]!.y - c[0]!.y) < 0.3 * Math.hypot(c[1]!.x - c[0]!.x, c[1]!.y - c[0]!.y);

async function readLooks(img: RGBA, known: Pick<Detection, "format" | "text" | "corners">[], read: Reader): Promise<Detection[]> {
  const out: Detection[] = [];
  for (const l of LOOKS) {
    try {
      for (const f of await readLook(img, l, read)) {
        if (f.error || !worthReporting(f)) continue;
        if ([...known, ...out].some((g) => family(g.format) === family(f.format) && sameCode(g.corners, f.corners, g.text === f.text))) continue;
        // in the inverted picture a reversed code reads as a normal one (and a normal one as reversed)
        out.push({ ...f, look: l, inverted: l === "inverted" ? !f.inverted : f.inverted });
      }
    } catch { /* a look that can't be made is skipped */ }
  }
  return out;
}

async function readIn(img: RGBA, look: string | undefined, read: Reader): Promise<Detection[]> {
  if (!look) return read(img);
  try {
    return (await readLook(img, look as Look, read)).map((g) => ({ ...g, inverted: look === "inverted" ? !g.inverted : g.inverted }));
  } catch {
    return [];
  }
}

/** The codes on one page from every detection pass, each once, corners in points. */
async function detect(src: PageSource, n: number, page: { w: number; h: number }, read: Reader) {
  const found: { f: Detection; pt: Pt[] }[] = [];
  // linear symbols seen only with a failed check (bars found, a character misread on a coarse grid)
  const unsure: { f: Detection; pt: Pt[] }[] = [];
  let sharpest: { dpi: number; shift: number; img: RGBA } | null = null;
  const whole = { x0: 0, y0: 0, x1: page.w, y1: page.h };
  for (const pass of DETECT_PASSES) {
    const k = pass.dpi / 72;
    if (pass.maxPixels && page.w * k * page.h * k > pass.maxPixels) continue;
    const img = await src.render(n, k, whole, pass.shift);
    if (!sharpest || pass.dpi > sharpest.dpi) sharpest = { ...pass, img };
    for (const f of await read(img)) {
      const pt = f.corners.map((p) => ({ x: (p.x - pass.shift) / k, y: (p.y - pass.shift) / k }));
      if (!worthReporting(f)) {
        if (!MATRIX.has(f.format) && /checksum/i.test(f.error ?? "") && !unsure.some((g) => near(g.pt, pt))) unsure.push({ f, pt });
        continue;
      }
      const same = found.findIndex((g) => family(g.f.format) === family(f.format) && sameCode(g.pt, pt, g.f.text === f.text));
      if (same < 0) found.push({ f, pt });
      else if (found[same]!.f.error && !f.error) found[same] = { f, pt };
      // an add-on read on a later pass belongs to the symbol already found
      else if (f.addOn && !found[same]!.f.addOn && !f.error && found[same]!.f.text === f.text) found[same] = { f: { ...found[same]!.f, addOn: f.addOn }, pt: found[same]!.pt };
      else if (!MATRIX.has(f.format) && !f.error && found[same]!.f.text === f.text && thin(found[same]!.pt)) found[same] = { f: found[same]!.f, pt: merged(found[same]!.pt, pt) };
    }
    if (found.length >= MAX_CODES) break;
  }
  if (sharpest && found.length < MAX_CODES) {
    const k = sharpest.dpi / 72, s = sharpest.shift;
    const known = found.map(({ f, pt }) => ({ format: f.format, text: f.text, corners: pt.map((p) => ({ x: p.x * k + s, y: p.y * k + s })) }));
    for (const f of await readLooks(sharpest.img, known, read)) found.push({ f, pt: f.corners.map((p) => ({ x: (p.x - s) / k, y: (p.y - s) / k })) });
  }
  // each unsure one, where nothing was read, drawn again close up and read in every look
  for (const u of unsure.slice(0, 8)) {
    if (found.length >= MAX_CODES) break;
    if (found.some((g) => near(g.pt, u.pt))) continue;
    const p = plan(u.f, u.pt, page);
    const cap = Math.min(MAX_SIDE / Math.max(p.r.x1 - p.r.x0, p.r.y1 - p.r.y0), 2400 / 72);
    const base = Math.max(DETECT_DPI / 72, 10 / p.xUnits);
    // its module count is a guess (Code 128 runs to any length): the planned scale, then finer
    retry: for (const want of [base, Math.max(base * 1.5, 600 / 72)]) {
      const scale = Math.min(want, cap);
      const img = await src.render(n, scale, p.r, 0);
      const ox = Math.floor(p.r.x0 * scale) / scale, oy = Math.floor(p.r.y0 * scale) / scale;
      const local = u.pt.map((c) => ({ x: (c.x - ox) * scale, y: (c.y - oy) * scale }));
      for (const l of [undefined, ...LOOKS.filter((x) => x !== "inverted")]) {
        const g = (await readIn(img, l, read)).find((d) => !d.error && family(d.format) === family(u.f.format) && near(d.corners, local));
        if (g) { found.push({ f: { ...g, ...(l ? { look: l } : {}) }, pt: g.corners.map((c) => ({ x: c.x / scale + ox, y: c.y / scale + oy })) }); break retry; }
      }
      if (scale >= cap) break;
    }
  }
  return found.slice(0, MAX_CODES);
}

export type FindOptions = { pages?: number[]; maxPages?: number; onProgress?: (msg: string) => void };

/** Every code on the chosen pages (all, up to 40, by default), each with its close-up at print resolution. */
export async function findCodes(src: PageSource | ImageSource, read: Reader, o: FindOptions = {}): Promise<{ codes: CloseUpCode[]; texts: Map<number, PageText | null>; skippedPages?: number }> {
  const out: CloseUpCode[] = [];
  const texts = new Map<number, PageText | null>();
  if (src.kind === "image") {
    const img = src.image;
    const page = { w: img.width, h: img.height };
    const plainReads: Detection[] = [];
    for (const f of await read(img)) {
      if (!worthReporting(f)) continue;
      const same = plainReads.findIndex((g) => family(g.format) === family(f.format) && sameCode(g.corners, f.corners, g.text === f.text));
      if (same < 0) plainReads.push(f);
      else if (plainReads[same]!.error && !f.error) plainReads[same] = f;
      else if (f.addOn && !plainReads[same]!.addOn && !f.error && plainReads[same]!.text === f.text) plainReads[same] = { ...plainReads[same]!, addOn: f.addOn };
      else if (!MATRIX.has(f.format) && !f.error && plainReads[same]!.text === f.text && thin(plainReads[same]!.corners)) plainReads[same] = { ...plainReads[same]!, corners: merged(plainReads[same]!.corners, f.corners) };
    }
    const found = [...plainReads, ...(plainReads.length < MAX_CODES ? await readLooks(img, plainReads, read) : [])].slice(0, MAX_CODES);
    for (const f of found) {
      const p = plan(f, f.corners, page);
      const x0 = Math.floor(p.r.x0), y0 = Math.floor(p.r.y0), w = Math.ceil(p.r.x1) - x0, h = Math.ceil(p.r.y1) - y0;
      const b = boxOf(f.corners);
      out.push({
        page: 1, format: f.format, text: f.text, ...(f.error ? { error: f.error } : {}), inverted: f.inverted, gs1: f.gs1, version: f.version, ...(f.grid ? { grid: f.grid } : {}), ...(f.addOn ? { addOn: f.addOn } : {}), ...(f.stacked ? { stacked: true } : {}), ecLevel: f.ecLevel, identifier: f.identifier,
        ...(f.look ? { look: f.look } : {}), ...(src.camera ? { camera: true } : {}),
        box: { x: b.x0 / page.w, y: b.y0 / page.h, w: (b.x1 - b.x0) / page.w, h: (b.y1 - b.y0) / page.h },
        modules: p.modules,
        closeUp: { ...crop(img, x0, y0, w, h), corners: f.corners.map((c) => ({ x: c.x - x0, y: c.y - y0 })), pxPerMm: src.pxPerMm, pageEdge: p.edge },
      });
    }
    return { codes: out, texts };
  }
  const all = Array.from({ length: Math.min(src.pageCount, o.maxPages ?? 40) }, (_, i) => i + 1);
  const pages = o.pages?.length ? o.pages.filter((n) => n >= 1 && n <= src.pageCount) : all;
  const skippedPages = o.pages?.length ? 0 : Math.max(0, src.pageCount - all.length);
  for (const n of pages) {
    o.onProgress?.(`page ${n}`);
    const page = await src.size(n);
    const found = await detect(src, n, page, read);
    if (src.text) texts.set(n, await src.text(n).catch(() => null));
    for (const { f, pt } of found) {
      const k = DETECT_DPI / 72;
      const p = plan(f, pt, page);
      // about ten pixels a module, never a giant close-up
      let scale = Math.max(k, 10 / p.xUnits);
      scale = Math.min(scale, MAX_SIDE / Math.max(p.r.x1 - p.r.x0, p.r.y1 - p.r.y0), 2400 / 72);
      const img = await src.render(n, scale, p.r, 0);
      const ox = Math.floor(p.r.x0 * scale) / scale, oy = Math.floor(p.r.y0 * scale) / scale;
      const local = pt.map((c) => ({ x: (c.x - ox) * scale, y: (c.y - oy) * scale }));
      // ZXing again on the close-up: corners at print resolution (the detection ones are a guess),
      // and at print resolution a tight code that misread on the coarse grid reads right
      const match = (g: Detection) => family(g.format) === family(f.format) && near(g.corners, local);
      let again = (await readIn(img, f.look, read)).find(match);
      // a scanned or blurred raster code can need another look at print resolution too
      for (const l of LOOKS) {
        if (again && !again.error) break;
        if (l === f.look || (l === "inverted") !== (f.look === "inverted")) continue;
        const g = (await readIn(img, l, read)).find(match);
        if (g && !g.error) again = g;
      }
      const r = again && !again.error ? again : f;
      const b = boxOf(pt);
      out.push({
        page: n, format: r.format, text: r.text, ...(r.error ? { error: r.error } : {}), inverted: r.inverted, gs1: r.gs1 || f.gs1, version: r.version ?? f.version, ...(r.grid ?? f.grid ? { grid: (r.grid ?? f.grid)! } : {}), ...(r.addOn ?? f.addOn ? { addOn: (r.addOn ?? f.addOn)! } : {}), ...(r.stacked || f.stacked ? { stacked: true } : {}), ecLevel: r.ecLevel ?? f.ecLevel,
        ...(f.look ? { look: f.look } : {}),
        identifier: r.identifier || f.identifier,
        // a real code reads again at print resolution; a pattern in type or a logo usually doesn't
        confirmed: !!(again && !again.error),
        box: { x: b.x0 / page.w, y: b.y0 / page.h, w: (b.x1 - b.x0) / page.w, h: (b.y1 - b.y0) / page.h },
        modules: p.modules,
        closeUp: { ...img, corners: again?.corners ?? local, pxPerMm: (scale * 72) / 25.4, pageEdge: p.edge, origin: { x: ox, y: oy } },
      });
    }
  }
  return { codes: out, texts, ...(skippedPages ? { skippedPages } : {}) };
}

function crop(img: RGBA, x0: number, y0: number, w: number, h: number): RGBA {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) out.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4), y * w * 4);
  return { data: out, width: w, height: h };
}
