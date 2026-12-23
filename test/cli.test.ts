import { fileURLToPath } from "node:url";
// The command line as people and CI run it: dist/cli.js on real files (the build comes first:
// `npm test` builds, or `npx tsc -p .`). And the GitHub Action's script, run against that build.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const Ajv = require("ajv").default as new (o?: object) => { compile(schema: object): ((data: unknown) => boolean) & { errors?: unknown } };
const Ajv4 = require("ajv-draft-04").default as typeof Ajv;

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "dist/cli.js");
const example = join(root, "examples/label.pdf");
const corpus = (f: string) => join(root, "bench/corpus/files", f);
const OK = corpus("sym-gs1128-ok-1.pdf"), CHECK = corpus("databar-databarlimited-330.pdf"), FAIL = corpus("colour-ean13-red.pdf"), GRADE_B = corpus("defect-ean13-contrast15.pdf");

function run(args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) {
  const env = { ...process.env, ...o.env };
  if (!o.env?.GITHUB_WORKSPACE) delete env.GITHUB_WORKSPACE;
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: o.cwd ?? root, env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// a folder of artwork: art/one.pdf (fine), art/packs/two.pdf (to check), art/packs/three.png,
// art/packs/blank.svg (no code), art/notes.txt, art/.cache/hidden.pdf
let dir: string;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "barcode-grader-cli-")));
  mkdirSync(join(dir, "art/packs"), { recursive: true });
  mkdirSync(join(dir, "art/.cache"), { recursive: true });
  copyFileSync(OK, join(dir, "art/one.pdf"));
  copyFileSync(CHECK, join(dir, "art/packs/two.pdf"));
  copyFileSync(corpus("png-ean13-100-600-600.png"), join(dir, "art/packs/three.png"));
  copyFileSync(FAIL, join(dir, "art/.cache/hidden.pdf"));
  writeFileSync(join(dir, "art/packs/blank.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="40mm" height="20mm" viewBox="0 0 40 20"><rect x="5" y="5" width="30" height="10" fill="#246"/></svg>');
  writeFileSync(join(dir, "art/notes.txt"), "not artwork");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const files = (out: string) => (JSON.parse(out) as { file: string }[]).map((f) => f.file);

describe("help and mistakes", () => {
  it("prints the help, and the version", () => {
    const h = run(["--help"]);
    expect(h.code).toBe(0);
    expect(h.out).toMatch(/^Usage: barcode-grader <file\|folder\|pattern>\.\.\. \[options\]/);
    for (const o of ["--format <name>", "text, json, sarif, html, markdown, junit", "--json", "--output <file>", "--report <name>=<file>", "--quiet", "--fail-on <level>", "--min-grade <A-D>", "--allow-empty", "--pages", "--width <mm>", "--dpi <n>", "--process <name>", "NO_COLOR"]) expect(h.out).toContain(o);
    expect(Math.max(...h.out.split("\n").map((l) => l.length))).toBeLessThanOrEqual(90);
    expect(run([]).code).toBe(2);
    expect(run(["--version"]).out.trim()).toBe(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version);
  });

  it("says what is wrong in a line, with exit code 2", () => {
    for (const [args, message] of [
      [["--nope", example], /Unknown option '--nope'/],
      [[example, "--format", "pdf"], /^Unknown --format pdf\. Use one of: text, json, sarif, html, markdown, junit/],
      [[example, "--fail-on", "warn"], /^Unknown --fail-on warn\. Use one of: check, fail, never/],
      [[example, "--min-grade", "E"], /^Unknown --min-grade E\. Use one of: A, B, C, D/],
      [[example, "--process", "litho"], /^Unknown --process litho\./],
      [[example, "--width", "wide"], /^--width takes a number above 0\. Got: wide/],
      [[example, "--report", "pdf=x.pdf"], /^--report takes <format>=<file>/],
      [["missing.pdf"], /^No such file: missing\.pdf/],
      [["nothing/**/*.pdf"], /^No PDF, PNG, JPEG or SVG files match: nothing\/\*\*\/\*\.pdf/],
    ] as [string[], RegExp][]) {
      const r = run(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err).toMatch(message);
      expect(r.err).not.toMatch(/\n\s+at /);
      expect(r.out).toBe("");
    }
  });

  it("reports a file it can't read and carries on", () => {
    const r = run(["art/notes.txt", "art/one.pdf", "--json"], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.err).toBe("art/notes.txt: Not a PDF, PNG, JPEG or SVG file.\n");
    const json = JSON.parse(r.out);
    expect(json[0]).toMatchObject({ file: "art/notes.txt", error: "Not a PDF, PNG, JPEG or SVG file." });
    expect(json[1]).toMatchObject({ file: "art/one.pdf", counts: { codes: 1, ok: 1 } });
  });
});

describe("the text report", () => {
  it("is plain when it isn't a terminal, and names one file by its base name", () => {
    const r = run([example]);
    expect(r.code).toBe(1);
    expect(r.out.startsWith("label.pdf: 3 codes on 1 page\n\nEAN-13  9501101100015\n  Check digit  right (5)\n")).toBe(true);
    expect(r.out).toContain("  Verdict      Will likely fail\n  x Below GS1's 80–200% for retail tills. Make it at least 80%.\n");
    expect(r.out).not.toMatch(/\u001b/);
    expect(r.err).toBe("");
  });

  it("names several by their paths and closes with the totals", () => {
    const r = run(["art/one.pdf", "art/packs/two.pdf"], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.out).toContain("art/one.pdf: 1 code on 1 page\n");
    expect(r.out).toContain("\n\nart/packs/two.pdf: 1 code on 1 page\n");
    expect(r.out.endsWith("\n\n2 files, 2 codes: 1 looks right, 1 to check\n")).toBe(true);
  });
});

describe("--fail-on", () => {
  it("check is the default: anything to check or fix is exit code 1", () => {
    expect(run([OK]).code).toBe(0);
    expect(run([CHECK]).code).toBe(1);
    expect(run([FAIL]).code).toBe(1);
    expect(run([CHECK, "--fail-on", "check"]).code).toBe(1);
  });

  it("fail lets what is only to check through", () => {
    expect(run([CHECK, "--fail-on", "fail"]).code).toBe(0);
    expect(run([FAIL, "--fail-on", "fail"]).code).toBe(1);
    expect(run([OK, CHECK, "--fail-on", "fail", "-q"]).code).toBe(0);
    expect(run([OK, CHECK, FAIL, "--fail-on", "fail", "-q"]).code).toBe(1);
  });

  it("never is exit code 0 whatever the codes are like, but not for a file that can't be read", () => {
    const r = run([FAIL, "--fail-on", "never"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Will likely fail");
    expect(run([FAIL, join(dir, "art/notes.txt"), "--fail-on", "never", "-q"]).code).toBe(2);
  });
});

describe("--min-grade", () => {
  it("fails a code predicted below it", () => {
    expect(run([GRADE_B]).code).toBe(0);
    expect(run([GRADE_B, "--min-grade", "B", "--fail-on", "fail"]).code).toBe(0);
    const r = run([GRADE_B, "--min-grade", "a", "--fail-on", "fail"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("  Verdict      Will likely fail\n  x Predicted grade B is below the minimum asked for (A).");
    const json = JSON.parse(run([GRADE_B, "--min-grade", "A", "--json"]).out);
    expect(json.codes[0]).toMatchObject({ verdict: "fail", grade: { letter: "B" } });
    expect(json.codes[0].issues.at(-1)).toMatchObject({ rule: "grade", level: "fail" });
  });
});

describe("--allow-empty", () => {
  it("a file without a code is exit code 2, or 0 when allowed", () => {
    const r = run(["art/packs/blank.svg"], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.out).toBe("blank.svg: no barcodes or 2D codes found\n");
    expect(run(["art/packs/blank.svg", "--allow-empty"], { cwd: dir }).code).toBe(0);
    expect(run(["art/packs/blank.svg", "art/one.pdf", "-q"], { cwd: dir }).code).toBe(2);
    expect(run(["art/packs/blank.svg", "art/one.pdf", "--allow-empty", "-q"], { cwd: dir }).code).toBe(0);
    expect(run(["art/packs/blank.svg", "art/packs/two.pdf", "--allow-empty", "-q"], { cwd: dir }).code).toBe(1);
  });
});

describe("files, folders and patterns", () => {
  const list = (...args: string[]) => files(run([...args, "--format", "json", "--allow-empty", "--fail-on", "never"], { cwd: dir }).out);

  it("expands patterns itself, in order, artwork only, hidden folders left out", () => {
    expect(list("art/**/*.pdf")).toEqual(["art/one.pdf", "art/packs/two.pdf"]);
    expect(list("art/**/*")).toEqual(["art/one.pdf", "art/packs/blank.svg", "art/packs/three.png", "art/packs/two.pdf"]);
    expect(list("art/*/*.{png,svg}")).toEqual(["art/packs/blank.svg", "art/packs/three.png"]);
    expect(list("art/packs/t[hw]*.p??")).toEqual(["art/packs/three.png", "art/packs/two.pdf"]);
    expect(list("**/one.pdf", "art/packs/*.pdf")).toEqual(["art/one.pdf", "art/packs/two.pdf"]);
    expect(list("art/.cache/*.pdf", "art/*.pdf")).toEqual(["art/.cache/hidden.pdf", "art/one.pdf"]);
    // a pattern is an array even when one file matches; a file named is one object
    // patterns come back with forward slashes on every system
    expect(list(join(dir, "art/*.pdf")).map((f: string) => f.replace(/\\/g, "/"))).toEqual([join(dir, "art/one.pdf").replace(/\\/g, "/")]);
    expect(JSON.parse(run(["art/one.pdf", "--json"], { cwd: dir }).out).file).toBe("art/one.pdf");
  });

  it("takes a folder as everything in it, and a file once however often it is named", () => {
    expect(list("art")).toEqual(["art/one.pdf", "art/packs/blank.svg", "art/packs/three.png", "art/packs/two.pdf"]);
    expect(list("art/packs/")).toEqual(["art/packs/blank.svg", "art/packs/three.png", "art/packs/two.pdf"]);
    expect(list("art/one.pdf", "art/*.pdf", "art")).toEqual(["art/one.pdf", "art/packs/blank.svg", "art/packs/three.png", "art/packs/two.pdf"]);
  });
});

describe("report formats and files", () => {
  it("--json is --format json: an object for one file, an array for several, valid against the schema", () => {
    const one = run([example, "--json"]);
    expect(one.code).toBe(1);
    expect(one.out).toBe(run([example, "--format", "json"]).out);
    const report = JSON.parse(one.out);
    expect(report).toMatchObject({ schemaVersion: 1, tool: { name: "barcode-grader" }, file: example, kind: "pdf", counts: { codes: 3, ok: 2, check: 0, fail: 1 } });
    const several = JSON.parse(run([example, OK, "--json"]).out);
    expect(several.map((f: { file: string }) => f.file)).toEqual([example, OK]);
    const v = new Ajv().compile(JSON.parse(readFileSync(join(root, "schema/report.schema.json"), "utf8")));
    expect(v(report), JSON.stringify(v.errors)).toBe(true);
    expect(v(several), JSON.stringify(v.errors)).toBe(true);
  });

  it("prints each format", () => {
    expect(run([example, "--format", "markdown"]).out).toMatch(/^### Barcode check: 1 of 3 codes will likely fail\n\n`label\.pdf`: 3 codes on 1 page\n/);
    expect(run([example, "--format", "html"]).out).toMatch(/^<!doctype html>[\s\S]*<h1 class="fail">1 of 3 codes will likely fail<\/h1>\n<p class="sub">label\.pdf: 3 codes on 1 page · \d{4}-\d\d-\d\d<\/p>/);
    expect(run([example, "--format", "junit"]).out).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<testsuites name="barcode-grader" tests="3" failures="1" errors="0" skipped="0">/);
    expect(run([CHECK, "--format", "junit", "--fail-on", "fail"]).out).toContain('tests="1" failures="0"');
  });

  it("writes SARIF with paths from the folder it runs in, or from GitHub's checkout", () => {
    const here = run(["art/one.pdf", "art/packs/two.pdf", "--format", "sarif"], { cwd: dir });
    expect(here.code).toBe(1);
    const log = JSON.parse(here.out);
    const v = new Ajv4({ strict: false, validateFormats: false }).compile(JSON.parse(readFileSync(join(root, "test/fixtures/sarif-2.1.0.schema.json"), "utf8")));
    expect(v(log), JSON.stringify(v.errors)).toBe(true);
    expect(log.runs[0].results).toHaveLength(1);
    expect(log.runs[0].results[0]).toMatchObject({ ruleId: "symbology", level: "warning", locations: [{ physicalLocation: { artifactLocation: { uri: "art/packs/two.pdf", uriBaseId: "%SRCROOT%" } } }] });
    const inPacks = JSON.parse(run(["two.pdf", "--format", "sarif"], { cwd: join(dir, "art/packs"), env: { GITHUB_WORKSPACE: dir } }).out);
    expect(inPacks.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe("art/packs/two.pdf");
    const outside = JSON.parse(run([CHECK, "--format", "sarif"], { cwd: dir }).out);
    expect(outside.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toMatch(/^file:\/\/\/.*databar-databarlimited-330\.pdf$/);
  });

  it("--output writes the report in place of printing it; --report writes more", () => {
    const r = run(["art/one.pdf", "art/packs/two.pdf", "--format", "html", "-o", "out/deep/report.html", "--report", "sarif=out/barcodes.sarif,junit=out/junit.xml", "--report", "markdown=out/summary, v2.md", "--report", "text=out/report.txt", "--report", "json=out/report.json"], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    const read = (f: string) => readFileSync(join(dir, "out", f), "utf8");
    expect(read("deep/report.html")).toMatch(/^<!doctype html>[\s\S]*<h2>art\/packs\/two\.pdf<\/h2>[\s\S]*<\/html>\n$/);
    expect(JSON.parse(read("barcodes.sarif")).version).toBe("2.1.0");
    expect(read("junit.xml")).toContain('<testsuite name="art/packs/two.pdf" tests="1" failures="1"');
    expect(read("summary, v2.md")).toMatch(/^### Barcode check: 1 of 2 codes to check\n/);
    expect(read("report.txt")).toMatch(/^art\/one\.pdf: 1 code on 1 page\n[\s\S]*\n\n2 files, 2 codes: 1 looks right, 1 to check\n$/);
    expect(files(read("report.json"))).toEqual(["art/one.pdf", "art/packs/two.pdf"]);
  });

  it("--quiet prints nothing and still writes", () => {
    const r = run(["art/one.pdf", "--quiet", "--report", "json=out/quiet.json"], { cwd: dir });
    expect(r).toMatchObject({ code: 0, out: "", err: "" });
    expect(JSON.parse(readFileSync(join(dir, "out/quiet.json"), "utf8"))).toMatchObject({ file: "art/one.pdf" });
  });

  it("keeps --pages, --dpi and --process", () => {
    expect(JSON.parse(run([example, "--json", "--pages", "2"]).out).codes).toEqual([]);
    const png = corpus("png-ean13-100-600-600.png");
    expect(JSON.parse(run([png, "--json", "--dpi", "300", "--process", "flexo"]).out).codes[0].size.magnification).toBe(200);
  });

  it("reports when the default 40-page cap skips pages, unless --pages was given", () => {
    const blankPdf = (pages: number) => {
      const kids = Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(" ");
      const objs = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages} >>\nendobj\n`,
        ...Array.from({ length: pages }, (_, i) => `${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>\nendobj\n`),
      ];
      let out = "%PDF-1.4\n";
      const offsets = [0];
      for (const o of objs) { offsets.push(Buffer.byteLength(out, "latin1")); out += o; }
      const xref = Buffer.byteLength(out, "latin1");
      out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
      return Buffer.from(`${out}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
    };
    writeFileSync(join(dir, "forty-five.pdf"), blankPdf(45));
    writeFileSync(join(dir, "forty.pdf"), blankPdf(40));

    const capped = run(["forty-five.pdf"], { cwd: dir });
    expect(capped.code).toBe(2);
    expect(capped.out).toBe("forty-five.pdf: no barcodes or 2D codes found on the first 40 of 45 pages; use --pages for the rest\n");

    const cappedJson = run(["forty-five.pdf", "--json", "--allow-empty"], { cwd: dir });
    expect(cappedJson.code).toBe(0);
    const parsed = JSON.parse(cappedJson.out);
    expect(parsed).toMatchObject({ pages: 45, skippedPages: 5 });
    const v = new Ajv().compile(JSON.parse(readFileSync(join(root, "schema/report.schema.json"), "utf8")));
    expect(v(parsed), JSON.stringify(v.errors)).toBe(true);

    const chosen = run(["forty-five.pdf", "--pages", "41"], { cwd: dir });
    expect(chosen.code).toBe(2);
    expect(chosen.out).toBe("forty-five.pdf: no barcodes or 2D codes found on 45 pages\n");
    const chosenJson = JSON.parse(run(["forty-five.pdf", "--pages", "41", "--json"], { cwd: dir }).out);
    expect("skippedPages" in chosenJson).toBe(false);

    const exact = run(["forty.pdf"], { cwd: dir });
    expect(exact.code).toBe(2);
    expect(exact.out).toBe("forty.pdf: no barcodes or 2D codes found on 40 pages\n");
  });
});

// The action is a bash script inside action.yml: taken out here and run as GitHub would, with
// BARCODE_GRADER_BIN pointing at this build in place of the npm package.
describe.skipIf(process.platform === "win32")("action.yml", () => {
  const yml = readFileSync(join(root, "action.yml"), "utf8");
  const at = yml.indexOf("      run: |\n");
  const script = yml.slice(at + "      run: |\n".length).split("\n    - ")[0]!.split("\n").map((l) => l.replace(/^ {8}/, "")).join("\n");

  function action(inputs: Record<string, string>, cwd = dir) {
    const work = mkdtempSync(join(dir, "action-"));
    const output = join(work, "output"), summary = join(work, "summary");
    writeFileSync(output, ""); writeFileSync(summary, "");
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", BARCODE_GRADER_BIN: cli, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_WORKSPACE: dir, RUNNER_TEMP: work, INPUT_FAIL_ON: "fail", INPUT_VERSION: "latest", INPUT_SARIF: "false", INPUT_SUMMARY: "true", INPUT_ALLOW_EMPTY: "true", ...inputs };
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd, env });
    const outputs = Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    // the grading step always exits 0 and leaves its status as an output; the next step fails on it
    return { code: outputs.status !== undefined ? Number(outputs.status) : r.status, out: r.stdout, err: r.stderr, outputs, summary: readFileSync(summary, "utf8") };
  }

  it("declares what the README of an action needs", () => {
    expect(yml).toMatch(/^name: Barcode grader\n/);
    expect(yml).toMatch(/branding:\n {2}icon: \S+\n {2}color: \S+/);
    expect(yml).toContain("using: composite");
    for (const k of ["files", "fail-on", "min-grade", "process", "version", "sarif", "summary", "working-directory"]) expect(yml).toMatch(new RegExp(`\\n  ${k}:\\n    description:`));
    for (const k of ["codes", "failed", "checks", "sarif-file", "json-file"]) expect(yml).toMatch(new RegExp(`\\n  ${k}:\\n    description: .*\\n    value: \\$\\{\\{ steps\\.grade\\.outputs\\.${k} \\}\\}`));
    // inputs reach the script through the environment, never pasted into it
    expect(script).not.toContain("${{");
    expect(yml).toContain("if: steps.grade.outputs.status != '0'");
  });

  it("passes when nothing will likely fail, with the counts, the summary and annotations", () => {
    const r = action({ INPUT_FILES: "art/**/*.pdf\n  art/packs/*.svg  \n" });
    expect(r.code).toBe(0);
    expect(r.outputs).toMatchObject({ codes: "2", failed: "0", checks: "1", "sarif-file": "" });
    expect(files(readFileSync(r.outputs["json-file"]!, "utf8"))).toEqual(["art/one.pdf", "art/packs/two.pdf", "art/packs/blank.svg"]);
    expect(r.summary).toMatch(/^### Barcode check: 1 of 2 codes to check\n/);
    expect(r.out).toContain("::warning file=art/packs/two.pdf,title=GS1 DataBar 19501101530000::GS1 DataBar Limited doesn't scan at retail tills;");
    expect(r.out).toContain("art/one.pdf: 1 code on 1 page");
  });

  it("fails when a code will likely fail, or on what is to check when asked, and writes SARIF when asked", () => {
    const strict = action({ INPUT_FILES: "art/**/*.pdf", INPUT_FAIL_ON: "check", INPUT_SARIF: "true", INPUT_SUMMARY: "false" });
    expect(strict.code).toBe(1);
    expect(strict.summary).toBe("");
    expect(existsSync(strict.outputs["sarif-file"]!)).toBe(true);
    expect(JSON.parse(readFileSync(strict.outputs["sarif-file"]!, "utf8")).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe("art/packs/two.pdf");

    const failing = action({ INPUT_FILES: "art/.cache/hidden.pdf" });
    expect(failing.code).toBe(1);
    expect(failing.outputs).toMatchObject({ codes: "1", failed: "1", checks: "0" });
    expect(failing.out).toMatch(/::error file=art\/\.cache\/hidden\.pdf,title=EAN-13 9501101100015::The bars are red/);

    const graded = action({ INPUT_FILES: "art/one.pdf", INPUT_MIN_GRADE: "A", INPUT_PROCESS: "flexo" });
    expect(graded.code).toBe(0);
  });

  it("runs in a working directory, with one file's JSON still an array and paths from the checkout", () => {
    const r = action({ INPUT_FILES: "two.pdf", INPUT_FAIL_ON: "check" }, join(dir, "art/packs"));
    expect(r.code).toBe(1);
    expect(files(readFileSync(r.outputs["json-file"]!, "utf8"))).toEqual(["two.pdf"]);
    expect(r.out).toContain("::warning file=art/packs/two.pdf,");
  });

  it("stops plainly on no files, a pattern that matches nothing, or a file without a code when that isn't allowed", () => {
    const none = action({ INPUT_FILES: " \n" });
    expect(none.code).toBe(2);
    expect(none.out).toContain("::error title=Barcode grader::The files input is empty.");
    const unmatched = action({ INPUT_FILES: "labels/**/*.pdf" });
    expect(unmatched.code).toBe(2);
    expect(unmatched.err).toContain("No PDF, PNG, JPEG or SVG files match: labels/**/*.pdf");
    expect(action({ INPUT_FILES: "art/packs/blank.svg", INPUT_ALLOW_EMPTY: "false" }).code).toBe(2);
  });
});
