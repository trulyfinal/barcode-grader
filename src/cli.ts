#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FORMATS, VERSION, applyMinGrade, countResults, formatAs, formatReport, type FailOn, type FileResult, type Format, type FormatOptions, type MinGrade } from "./report/index.js";
import { totalsLine } from "./report/text.js";
import { PRINT_PROCESSES, type PrintProcess } from "./rules/print.js";

const HELP = `Usage: barcode-grader <file|folder|pattern>... [options]

Finds every barcode and 2D code in each PDF, PNG, JPEG or SVG and checks it against
GS1's rules: check digit, size (magnification, X-dimension), bar height, quiet zones,
colour contrast in red light, and a predicted ISO/IEC 15416 / 15415 grade.

Files
  A file, a folder (every .pdf .png .jpg .jpeg .svg in it, at any depth) or a pattern
  such as "artwork/**/*.pdf". Patterns are expanded here, not by the shell, so quote
  them. * ? [abc] {a,b} and ** work; a pattern takes artwork files only.

Report
  --format <name>         ${FORMATS.join(", ")} (default: text)
  --json                  the same as --format json (one object for one file named;
                          an array for several files, a folder or a pattern)
  -o, --output <file>     write the report to a file instead of printing it
  --report <name>=<file>  write one more report to a file; repeat it, or join with commas:
                          --report html=report.html,sarif=barcodes.sarif
  -q, --quiet             print no report (files are still written, errors still shown)

Checks
  --fail-on <level>       what makes the exit code 1: check (anything to check or fix;
                          the default), fail (only what will likely fail), never
  --min-grade <A-D>       a code predicted below this grade will likely fail
  --allow-empty           a file without any code is fine (exit 0, not 2)
  --pages 1,3-5           only these pages or ranges (PDF; default: all, up to 40)
  --width <mm>            a picture's printed width, when the file has no resolution
  --dpi <n>               a picture's resolution, overriding the file's
  --process <name>        the print process, noted beside the measured bar width
                          adjustment: ${PRINT_PROCESSES.join(", ")}

  -h, --help              this help
  -v, --version           the version

Exit code: 0 all codes look right, 1 something to check or fix (see --fail-on),
2 no codes in a file (see --allow-empty), no file matched, or a file couldn't be read.
Colour is used in a terminal; set NO_COLOR to turn it off.`;

const ARTWORK = /\.(pdf|png|jpe?g|svg)$/i;
const MAGIC = /[*?[{]/;

/** A plain message for the user and exit code 2. */
class UsageError extends Error {}

// A pattern as a regular expression over a path with forward slashes.
function patternToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // "**/" is any folders, or none; a bare "**" is anything
        if (pattern[i + 2] === "/") { re += "(?:[^/]+/)*"; i += 2; } else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) { re += "\\["; continue; }
      const body = pattern.slice(i + 1, end).replace(/\\/g, "\\\\");
      re += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
      i = end;
    } else if (ch === "{") {
      const end = pattern.indexOf("}", i);
      if (end < 0) { re += "\\{"; continue; }
      re += `(?:${pattern.slice(i + 1, end).split(",").map((alt) => patternToRegExp(alt).source.slice(1, -1)).join("|")})`;
      i = end;
    } else re += ch.replace(/[\\^$+.()|{}\]]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// Every file under a folder, as paths from it with forward slashes, sorted. Hidden folders and
// node_modules are skipped unless the pattern asks for them.
function walk(dir: string, depth: number, hidden: boolean, prefix = ""): string[] {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!hidden && (e.name.startsWith(".") || e.name === "node_modules")) continue;
    const full = `${dir}/${e.name}`;
    let isDir = e.isDirectory(), isFile = e.isFile();
    if (e.isSymbolicLink()) { try { const s = statSync(full); isDir = s.isDirectory(); isFile = s.isFile(); } catch { continue; } }
    if (isFile) out.push(prefix + e.name);
    else if (isDir && depth > 1) out.push(...walk(full, depth - 1, hidden, `${prefix}${e.name}/`));
  }
  return out;
}

/** The files an argument names: itself, the artwork in a folder, or what a pattern matches. */
function expand(arg: string): string[] {
  if (existsSync(arg)) {
    if (!statSync(arg).isDirectory()) return [arg];
    const root = arg.replace(/[\\/]+$/, "") || arg;
    return walk(root, Infinity, false).filter((f) => ARTWORK.test(f)).map((f) => `${root}/${f}`);
  }
  if (!MAGIC.test(arg)) throw new UsageError(`No such file: ${arg}`);
  const pattern = sep === "\\" ? arg.replace(/\\/g, "/") : arg;
  const parts = pattern.split("/");
  const first = parts.findIndex((p) => MAGIC.test(p));
  const base = parts.slice(0, first).join("/");
  const rest = parts.slice(first).join("/");
  const re = patternToRegExp(rest);
  const depth = rest.includes("**") ? Infinity : parts.length - first;
  const hidden = /(^|\/)\.[^/]|(^|\/)node_modules(\/|$)/.test(rest);
  const root = first === 0 ? "." : base || "/";
  return walk(root, depth, hidden).filter((f) => ARTWORK.test(f) && re.test(f)).map((f) => (first === 0 ? f : `${base}/${f}`));
}

function parsePages(value: string): number[] {
  const pages: number[] = [];
  for (const part of value.split(",")) {
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const from = Number(range[1]), to = Number(range[2]);
      if (from < 1 || to < from) throw new UsageError(`--pages takes page numbers and ranges like 1,3-5. Got: ${part}`);
      for (let n = from; n <= to; n++) pages.push(n);
    } else {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 1) throw new UsageError(`--pages takes page numbers and ranges like 1,3-5. Got: ${part}`);
      pages.push(n);
    }
  }
  return [...new Set(pages)];
}

function parseReports(values: string[]): { format: Format; file: string }[] {
  const split = new RegExp(`,(?=(?:${FORMATS.join("|")})=)`);
  return values.flatMap((v) => v.split(split)).map((pair) => {
    const eq = pair.indexOf("=");
    const format = pair.slice(0, eq) as Format, file = pair.slice(eq + 1);
    if (eq < 1 || !file || !FORMATS.includes(format)) throw new UsageError(`--report takes <format>=<file>, with one of: ${FORMATS.join(", ")}. Got: ${pair}`);
    return { format, file };
  });
}

function write(file: string, text: string) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
}

// A file's URI in SARIF: from the repository root (GitHub's checkout, else the folder this runs in)
function sarifUri(file: string): string {
  // real paths on both sides: a checkout or a temp folder is often behind a symbolic link
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const rel = relative(real(process.env.GITHUB_WORKSPACE || process.cwd()), real(file));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return pathToFileURL(resolve(file)).href;
  return rel.split(sep).map(encodeURIComponent).join("/");
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string" }, json: { type: "boolean" }, output: { type: "string", short: "o" }, report: { type: "string", multiple: true }, quiet: { type: "boolean", short: "q" },
      "fail-on": { type: "string" }, "min-grade": { type: "string" }, "allow-empty": { type: "boolean" },
      pages: { type: "string" }, width: { type: "string" }, dpi: { type: "string" }, process: { type: "string" },
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
    },
  });
  if (values.version) { console.log(VERSION); return 0; }
  if (values.help || !positionals.length) { console.log(HELP); return values.help ? 0 : 2; }

  const format = (values.format ?? (values.json ? "json" : "text")) as Format;
  if (!FORMATS.includes(format)) throw new UsageError(`Unknown --format ${format}. Use one of: ${FORMATS.join(", ")}`);
  const failOn = (values["fail-on"] ?? "check") as FailOn;
  if (!["check", "fail", "never"].includes(failOn)) throw new UsageError(`Unknown --fail-on ${failOn}. Use one of: check, fail, never`);
  const minGrade = values["min-grade"]?.toUpperCase() as MinGrade | undefined;
  if (minGrade && !["A", "B", "C", "D"].includes(minGrade)) throw new UsageError(`Unknown --min-grade ${values["min-grade"]}. Use one of: A, B, C, D`);
  const process_ = values.process as PrintProcess | undefined;
  if (process_ && !PRINT_PROCESSES.includes(process_)) throw new UsageError(`Unknown --process ${process_}. Use one of: ${PRINT_PROCESSES.join(", ")}`);
  const positive = (name: "width" | "dpi") => {
    if (values[name] === undefined) return undefined;
    const n = Number(values[name]);
    if (!(n > 0) || !Number.isFinite(n)) throw new UsageError(`--${name} takes a number above 0. Got: ${values[name]}`);
    return n;
  };
  const opts = {
    pages: values.pages ? parsePages(values.pages) : undefined,
    widthMm: positive("width"),
    dpi: positive("dpi"),
    process: process_,
  };
  const reports = parseReports(values.report ?? []);

  const files: string[] = [];
  for (const arg of positionals) {
    const found = expand(arg);
    if (!found.length) throw new UsageError(`No PDF, PNG, JPEG or SVG files match: ${arg}`);
    for (const f of found) if (!files.includes(f)) files.push(f);
  }

  // text is printed file by file as it is ready; the other formats are one document at the end
  const live = format === "text" && !values.output && !values.quiet;
  const colour = live && !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
  const one = files.length === 1;
  const label = (file: string) => (one ? basename(file) : file);

  const { gradeFile } = await import("./node.js");
  const results: FileResult[] = [];
  let worst = 0;
  for (const [i, file] of files.entries()) {
    try {
      let r = await gradeFile(file, opts);
      if (minGrade) r = applyMinGrade(r, minGrade);
      results.push({ file, ...r });
      if (live) console.log(`${i ? "\n" : ""}${formatReport(r, label(file), { colour })}`);
      const code = !r.codes.length ? (values["allow-empty"] ? 0 : 2) : failOn !== "never" && r.codes.some((c) => (failOn === "fail" ? c.verdict === "fail" : c.verdict !== "ok")) ? 1 : 0;
      worst = Math.max(worst, code);
    } catch (e) {
      const message = String((e as Error).message ?? e);
      results.push({ file, error: message });
      // in a terminal or a CI log, whatever the report's format
      console.error(`${label(file)}: ${message}`);
      worst = 2;
    }
  }
  if (live && !one) console.log(`\n${totalsLine(countResults(results))}`);

  const fo: FormatOptions = { failOn, allowEmpty: !!values["allow-empty"], uri: sarifUri };
  // JSON is one object when one file was named, as it always was; a folder, a pattern or several files are an array, however many they turn out to be
  const single = positionals.length === 1 && one && files[0] === positionals[0];
  // where people read it, one file goes by its base name; where tools do, by its path
  const named = (f: Format): FileResult | FileResult[] => (f === "json" ? (single ? results[0]! : results) : !one || f === "sarif" || f === "junit" ? results : { ...results[0]!, file: label(files[0]!) });
  const render = (f: Format) => formatAs(f, named(f), f === "html" ? { ...fo, date: new Date().toISOString().slice(0, 10) } : fo);
  if (values.output) write(values.output, render(format));
  else if (!live && !values.quiet) console.log(render(format).replace(/\n$/, ""));
  for (const r of reports) write(r.file, render(r.format));
  return worst;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  // a wrong option or a file that isn't there: one plain line, no stack
  const usage = e instanceof UsageError || (e as { code?: string })?.code?.startsWith("ERR_PARSE_ARGS");
  console.error(usage ? `${(e as Error).message}\nTry: barcode-grader --help` : e);
  process.exitCode = 2;
});
