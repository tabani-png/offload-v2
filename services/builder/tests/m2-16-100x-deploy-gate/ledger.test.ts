// LEDGER and NORULE: Offload's own reading of the 100x ledger (verify/ledger.tsv) in an artifact, ported from 100x
// 0.1.3 lib/verify.mjs (MIT) and checked against values the pinned CLI printed.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeFiles, hashCovers, LEDGER_COLUMNS, ledgerTsv, noRule, parseLedger, readLedger, rowState } from "../../src/gate100x/ledger.ts";
import { holdingRow, ledgerArtifact, RED_SLUG, ROUTINE_JSON, SLUG_TEST, SLUG_TS, toFiles } from "./fixtures.ts";

const ROOT = join(import.meta.dir, "../../../..");

// Bytes and hashes from a run of the pinned CLI (100x 0.1.3, `hashCovers` in lib/verify.mjs) on this exact fixture.
const CONFORMANCE = {
  "transforms/slug.ts": 'export const slug = (s: string) => s.trim().toLowerCase().replace(/\\s+/g, "-");\n',
  "transforms/slug.test.ts": 'import { expect, test } from "bun:test";\nimport { slug } from "./slug.ts";\ntest("slug", () => expect(slug("A b")).toBe("a-b"));\n',
  "transforms/pad.ts": "export const pad = (s: string) => s;\n",
  "routine.json": '{"name":"slugify","steps":[]}\n',
};
const CLI_LEDGER =
  "id\tkind\tproperty\tcovers\tcovers_hash\tcommand\tlevel\tred\tstatus\tchecked_at\tcommit\tran_hash\n" +
  "slug-lower\tpostcondition\tslug returns lowercase text with single dashes for spaces\ttransforms/slug.ts\tf0a1ac998ec86032\tbun test transforms/slug.test.ts\tsampled\tverify/red/slug-lower.txt\tholds\t2026-11-29T16:16:11Z\tno-commit\tf0a1ac998ec86032\n";

describe("m2-16 ledger", () => {
  test("LEDGER: hashCovers matches the pinned 100x CLI byte for byte (file, folder, and a list)", () => {
    const files = toFiles(CONFORMANCE);
    expect(hashCovers(files, ["transforms/slug.ts"])).toEqual({ hash: "f0a1ac998ec86032", files: 1, missing: [] });
    expect(hashCovers(files, ["transforms"])).toEqual({ hash: "871bc79b96fdd975", files: 3, missing: [] });
    expect(hashCovers(files, ["transforms/slug.ts", "routine.json"])).toEqual({ hash: "710ea1236e6fe520", files: 2, missing: [] });
    expect(hashCovers(files, ["gone.ts"]).missing).toEqual(["gone.ts"]);
  });

  test("LEDGER: parseLedger reads the CLI's own ledger.tsv with the 12 columns of 100x 0.1.3", () => {
    expect(LEDGER_COLUMNS).toEqual(["id", "kind", "property", "covers", "covers_hash", "command", "level", "red", "status", "checked_at", "commit", "ran_hash"]);
    const rows = parseLedger(CLI_LEDGER);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "slug-lower", kind: "postcondition", covers: "transforms/slug.ts", covers_hash: "f0a1ac998ec86032", status: "holds", red: "verify/red/slug-lower.txt" });
    expect(parseLedger(ledgerTsv(rows))).toEqual(rows);
  });

  test("LEDGER: a property holds only when green, current and shown failing on a planted bug", () => {
    const files = toFiles({ ...CONFORMANCE, "verify/ledger.tsv": CLI_LEDGER, "verify/red/slug-lower.txt": RED_SLUG });
    const row = parseLedger(CLI_LEDGER)[0]!;
    expect(rowState(files, row)).toEqual({ state: "holds", why: "" });
  });

  test("LEDGER: a change to the covered code marks the property stale", () => {
    const row = parseLedger(CLI_LEDGER)[0]!;
    const changed = toFiles({ ...CONFORMANCE, "transforms/slug.ts": CONFORMANCE["transforms/slug.ts"] + "// changed\n", "verify/red/slug-lower.txt": RED_SLUG });
    expect(rowState(changed, row).state).toBe("stale");
    const gone = toFiles({ "routine.json": ROUTINE_JSON, "verify/red/slug-lower.txt": RED_SLUG });
    expect(rowState(gone, row)).toMatchObject({ state: "stale" });
  });

  test("LEDGER: a property whose last run failed is broken, one never run is unchecked", () => {
    const files = toFiles({ ...CONFORMANCE, "verify/red/slug-lower.txt": RED_SLUG });
    const row = parseLedger(CLI_LEDGER)[0]!;
    expect(rowState(files, { ...row, status: "broken" }).state).toBe("broken");
    expect(rowState(files, { ...row, status: "unchecked" }).state).toBe("unchecked");
  });

  test("LEDGER: a property never seen failing (no red file, or a red file with no FAIL line) is unproven", () => {
    const row = parseLedger(CLI_LEDGER)[0]!;
    expect(rowState(toFiles(CONFORMANCE), row).state).toBe("unproven");
    expect(rowState(toFiles({ ...CONFORMANCE, "verify/red/slug-lower.txt": "all 3 tests pass\n" }), row).state).toBe("unproven");
    // The red path may not leave the artifact; the default path is used instead.
    expect(rowState(toFiles({ ...CONFORMANCE, "verify/red/slug-lower.txt": RED_SLUG }), { ...row, red: "../outside.txt" }).state).toBe("holds");
    expect(rowState(toFiles({ ...CONFORMANCE, "elsewhere.txt": RED_SLUG }), { ...row, red: "/etc/elsewhere.txt" }).state).toBe("unproven");
  });

  test("LEDGER: readLedger gives every row's state, and an artifact with no ledger has no rows", () => {
    const art = toFiles(ledgerArtifact());
    const r = readLedger(art);
    expect(r.states).toEqual([{ id: "slug-lower", kind: "postcondition", state: "holds", why: "" }]);
    expect(r.no_rule).toEqual([]);
    expect(readLedger(toFiles({ "slug.ts": SLUG_TS })).rows).toEqual([]);
  });

  test("LEDGER: the repo's own verify/ledger.tsv has properties and every one holds on the code as it is now", () => {
    const text = readFileSync(join(ROOT, "verify/ledger.tsv"), "utf8");
    const rows = parseLedger(text);
    const props = rows.filter((r) => r.kind !== "waived");
    expect(props.length).toBeGreaterThanOrEqual(3);
    const paths = new Set<string>();
    for (const r of rows) for (const c of r.covers.split(",")) paths.add(c);
    paths.add("verify/ledger.tsv");
    for (const r of rows) paths.add(r.red);
    const files = [...paths].map((p) => ({ path: p, bytes: new Uint8Array(readFileSync(join(ROOT, p))) }));
    for (const r of props) expect({ id: r.id, ...rowState(files, r) }).toEqual({ id: r.id, state: "holds", why: "" });
  });
});

describe("m2-16 NO RULE", () => {
  test("NORULE: a code file no property covers is NO RULE", () => {
    const art = toFiles(ledgerArtifact({ extra: { "pad.ts": "export const pad = (s: string) => s;\n" } }));
    expect(noRule(art, readLedger(art).rows)).toEqual(["pad.ts"]);
    expect(readLedger(art).no_rule).toEqual(["pad.ts"]);
  });

  test("NORULE: a waiver does not excuse a code file in the gate", () => {
    const art = ledgerArtifact({
      extra: { "pad.ts": "export const pad = (s: string) => s;\n" },
      rows: (code) => [holdingRow(code), { ...holdingRow(code, { id: "waived-pad-ts", covers: "pad.ts" }), kind: "waived", status: "waived", command: "", level: "", red: "" }],
    });
    // the waiver row covers a file that is not in `code`, so re-hash it over the full artifact
    const files = toFiles(art);
    const rows = readLedger(files).rows;
    expect(rows.map((r) => r.kind)).toEqual(["postcondition", "waived"]);
    expect(noRule(files, rows)).toEqual(["pad.ts"]);
  });

  test("NORULE: tests, routine.json, the ledger folder and non-code files need no rule", () => {
    const files = toFiles({ "slug.ts": SLUG_TS, "slug.test.ts": SLUG_TEST, "tests/x.ts": "x", "routine.json": ROUTINE_JSON, "verify/check.mjs": "x", "README.md": "x", "node_modules/a/index.js": "x", "bunfig.config.ts": "x" });
    expect(codeFiles(files)).toEqual(["slug.ts"]);
  });

  test("NORULE: a folder in covers covers every code file under it", () => {
    const code = { "transforms/a.ts": "export const a = 1;\n", "transforms/b.ts": "export const b = 2;\n", "routine.json": ROUTINE_JSON };
    const art = toFiles(ledgerArtifact({ code, rows: (c) => [holdingRow(c, { covers: "transforms" })] }));
    expect(noRule(art, readLedger(art).rows)).toEqual([]);
  });
});
