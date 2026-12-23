// What every report format is written from: the files that were checked, each with its report or
// the reason it couldn't be read, and the words the formats share.
import type { FileReport } from "../core.js";
import type { CodeReport, Rule, Verdict } from "../rules/check.js";
import { VERSION } from "./version.js";

/** The name and version every report carries. */
export const TOOL = { name: "barcode-grader", version: VERSION } as const;

/** A file that was read and checked: its name (or path) with its report. */
export type GradedFile = { file: string } & FileReport;
/** A file that couldn't be read, with the reason. */
export type FailedFile = { file: string; error: string };
/** One checked file: its report, or why it couldn't be read. */
export type FileResult = GradedFile | FailedFile;

/** Whether a file was read and checked (it may still have no codes). */
export const isGraded = (r: FileResult): r is GradedFile => "codes" in r;

/** The lowest grade a check accepts. */
export type MinGrade = "A" | "B" | "C" | "D";
/** Which verdicts count as a failed check: anything to check or fix, only what will likely fail, or nothing. */
export type FailOn = "check" | "fail" | "never";

/** Every format's name. */
export const FORMATS = ["text", "json", "sarif", "html", "markdown", "junit"] as const;
/** A report format. */
export type Format = (typeof FORMATS)[number];

/** How many files and codes, and how the codes came out. */
export type Counts = {
  files: number;
  /** files that couldn't be read */
  unreadable: number;
  /** files that were read and have no code */
  empty: number;
  codes: number;
  ok: number;
  check: number;
  fail: number;
};

/** Count the codes of one report or several by verdict. */
export function countResults(results: FileResult | readonly FileResult[]): Counts {
  const list = Array.isArray(results) ? (results as readonly FileResult[]) : [results as FileResult];
  const n: Counts = { files: list.length, unreadable: 0, empty: 0, codes: 0, ok: 0, check: 0, fail: 0 };
  for (const r of list) {
    if (!isGraded(r)) { n.unreadable++; continue; }
    if (!r.codes.length) n.empty++;
    for (const c of r.codes) { n.codes++; n[c.verdict]++; }
  }
  return n;
}

const ORDER = "FDCBA";

/**
 * The report with every code predicted below `min` turned into a failure: it gains a `grade` issue
 * and its verdict becomes `fail`. Codes without a predicted grade (photos, unread codes) are left as
 * they are. Returns a new report; the one given is not changed.
 */
export function applyMinGrade<T extends FileReport>(report: T, min: MinGrade): T {
  return {
    ...report,
    codes: report.codes.map((c): CodeReport => {
      if (!c.grade || ORDER.indexOf(c.grade.letter) >= ORDER.indexOf(min)) return c;
      return { ...c, verdict: "fail", issues: [...c.issues, { rule: "grade", level: "fail", text: `Predicted grade ${c.grade.letter} is below the minimum asked for (${min}).` }] };
    }),
  };
}

/** The words for a verdict, the same in every format. */
export const VERDICT: Record<Verdict, string> = { ok: "Looks right", check: "Check this", fail: "Will likely fail" };

const hex = (rgb: number[]) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const x = (v: number | null) => (v == null ? "?" : `${Math.max(0, v).toFixed(1)}X`);

/** What a code says, as the reports show it: the link, the number, or "(unread)". */
export function shownValue(c: CodeReport): string {
  return c.error ? "(unread)" : (/^https?:\/\//i.test(c.text) ? c.text : c.value).slice(0, 120);
}

/** A code's measurements as label and value pairs, in the order the reports list them. */
export function measurementRows(c: CodeReport): [string, string][] {
  const out: [string, string][] = [];
  if (c.error) out.push(["Reads", `found, not decoded (${c.error})`]);
  if (c.checkDigit) out.push(["Check digit", c.checkDigit.ok ? `right (${c.checkDigit.expected})` : `wrong, should be ${c.checkDigit.expected}`]);
  if (c.size) {
    const s = c.size;
    const range = s.minPct != null && s.maxPct != null ? `GS1: ${s.minPct}–${s.maxPct}% for ${s.context}` : s.minMm != null ? `GS1: X ${s.minMm}–${s.maxMm} mm for ${s.context}` : "no GS1 size range for this symbology";
    out.push(["Size", `${s.magnification != null ? `${s.magnification}%, ` : ""}X ${s.xMm.toFixed(3)} mm (${range})`]);
  } else if (!c.error && !c.photo) out.push(["Size", "not measured: the file has no print size"]);
  if (c.barHeight) out.push(["Bar height", `${c.barHeight.mm.toFixed(1)} mm${c.barHeight.neededMm ? ` (needs ${c.barHeight.neededMm.toFixed(1)} mm at this size)` : ""}`]);
  if (c.quiet) {
    const q = c.quiet;
    const sides = (["left", "right", "top", "bottom"] as const).filter((k) => q[k] != null);
    const need = (k: string) => (k === "right" ? q.need.right : q.need.left);
    out.push(["Quiet zones", sides.map((k) => `${k} ${x(q[k])} of ${need(k)}X`).join(", ") || "not measured"]);
  }
  if (c.colour) out.push(["Contrast", `${Math.round(c.colour.contrast * 100)}% in red light (bars ${hex(c.colour.bar)} on ${hex(c.colour.space)})`]);
  if (c.grade) out.push(["Grade", `${c.grade.letter} (${c.grade.notation}), predicted from the artwork${c.grade.limiting ? `; lowest: ${c.grade.limiting}` : ""}`]);
  else if (c.photo) out.push(["Grade", "not predicted: this looks like a photo, not artwork"]);
  return out;
}

/** A file's first line: how many codes, on how many pages, and whether sizes were measured. */
export function fileLine(r: FileReport): string {
  const n = r.codes.length;
  const pages = r.kind !== "pdf" ? "" : r.skippedPages ? ` on the first ${r.pages - r.skippedPages} of ${r.pages} pages; use --pages for the rest` : ` on ${r.pages} page${r.pages === 1 ? "" : "s"}`;
  return `${n === 0 ? "no barcodes or 2D codes found" : `${n} code${n === 1 ? "" : "s"}`}${pages}${r.sized ? "" : " (no print size: sizes not measured)"}`;
}

/** Whether a code's page is worth naming: only in a PDF of several pages. */
export const showsPage = (r: FileReport) => r.kind === "pdf" && r.pages > 1;

/** The whole check in one line, worst news first: "1 of 3 codes will likely fail, 1 to check". */
export function verdictLine(n: Counts): string {
  const parts: string[] = [];
  if (!n.codes) parts.push(n.unreadable && n.unreadable === n.files ? "" : "No barcodes or 2D codes found");
  else if (n.fail) parts.push(`${n.fail} of ${n.codes} code${n.codes === 1 ? "" : "s"} will likely fail`, ...(n.check ? [`${n.check} to check`] : []));
  else if (n.check) parts.push(`${n.check} of ${n.codes} code${n.codes === 1 ? "" : "s"} to check`);
  else parts.push(n.codes === 1 ? "The code looks right" : `All ${n.codes} codes look right`);
  if (n.unreadable) parts.push(`${n.unreadable} file${n.unreadable === 1 ? "" : "s"} couldn't be read`);
  return parts.filter(Boolean).join(", ");
}

/** What each rule checks, in a sentence, and its page in the documentation. */
export const RULES: Record<Rule, { name: string; short: string; full: string }> = {
  read: { name: "Read", short: "The code decodes", full: "The code was found but could not be decoded, so a scanner is unlikely to read it either." },
  checkDigit: { name: "CheckDigit", short: "The check digit matches the number", full: "The last digit of a GTIN, SSCC or other GS1 key is calculated from the others. A wrong one means the number was mistyped or the barcode was made from the wrong number." },
  size: { name: "Size", short: "Size is inside GS1's range", full: "The magnification (EAN/UPC) or X-dimension is inside the range GS1's General Specifications give for where the code is scanned." },
  barHeight: { name: "BarHeight", short: "Bars are tall enough for their size", full: "Linear barcodes need a minimum bar height at each magnification. Shortened (truncated) bars are hard to scan at a till." },
  quiet: { name: "QuietZones", short: "Enough clear space around the code", full: "Each symbology needs clear space (quiet zones) around it, measured in modules (X). Artwork or text inside it stops scanners finding the code." },
  colour: { name: "Colour", short: "Enough contrast in a scanner's red light", full: "Scanners read in red light: bars must be dark and the background light at about 660 nm. Red, orange and yellow bars, dark backgrounds and reversed codes fail." },
  symbology: { name: "Symbology", short: "The symbology's own GS1 rules", full: "Rules that belong to one symbology: GS1-128 and GS1 DataMatrix element strings and dates, ITF-14 bearer bars and wide-to-narrow ratio, GS1 DataBar forms, GS1 Digital Link syntax." },
  content: { name: "Content", short: "What the code says matches the pack", full: "The digits printed under the bars match what the bars encode, the number's prefix suits the product, and one pack doesn't carry two different numbers." },
  grade: { name: "Grade", short: "Predicted ISO/IEC 15416 / 15415 grade", full: "The print-quality grade predicted from the artwork is below what GS1 asks for where the code is scanned, or below the minimum asked for in this check." },
  print: { name: "Print", short: "Bar width reduction for the print process", full: "The bars' width against the nominal, compared with the bar width reduction typical for the print process named." },
};

/** Where a rule is explained. */
export const ruleUrl = (rule: string) => `https://trulyfinal.github.io/barcode-grader/docs/rules/${rule}`;
