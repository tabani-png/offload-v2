// The 100x ledger (verify/ledger.tsv) as Offload reads it, over an artifact's files in memory (slice m2-16).
//
// Ported from 100x-engineer-skill 0.1.3 lib/verify.mjs (MIT, Copyright (c) 2026 Dead Internet Studios; see NOTICE): the ledger
// columns, `hashCovers` (sha256 over every covered file's path and bytes, first 16 hex), `redProof`, `rowState` and
// `covering`, plus the code-file rule of `changedCode`. Rewritten in TypeScript over SandboxFile[] so the builder decides
// the ledger state in code and checks the CLI's own answer against it. Two changes for the gate, both stricter:
//   - a waiver never excuses a code file (a waived code file is NO RULE here; 100x only warns), and
//   - the whole artifact counts, not a git diff (an artifact has no branch), and
//   - gateCodeFiles is stricter than 100x's code-file rule: vendor/, dist/, build/, *.config.*, verify/ and .mts, .cts,
//     .sh and .sql files are code too, so logic cannot hide from NO RULE behind a file name (review round 1).
//   - rowProblems refuses ids and kinds 100x itself would not accept, so worker text never reaches a receipt.
//
// A row is holds (green, current, and it has failed once on a planted bug), stale (the covered code changed after the
// last sync, or a covered path is gone), broken (the last run failed), unproven (green but never seen failing),
// unchecked (never run) or waived.
import { createHash } from "node:crypto";
import type { SandboxFile } from "../sandbox/provider.ts";

export const LEDGER_FILE = "verify/ledger.tsv";
export const LEDGER_COLUMNS = ["id", "kind", "property", "covers", "covers_hash", "command", "level", "red", "status", "checked_at", "commit", "ran_hash"] as const;
export type LedgerColumn = (typeof LEDGER_COLUMNS)[number];
export type LedgerRow = Record<LedgerColumn, string>;
export type RowState = "holds" | "stale" | "broken" | "unproven" | "unchecked" | "waived";
export interface RowView {
  id: string;
  kind: string;
  state: RowState;
  why: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".100x", "dist", "build", "coverage", ".next", "vendor"]);
const CODE = /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|php|lua|gd|scala|ex|exs|clj|dart|zig)$/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|fixtures)\/|\.(?:test|spec)\.[a-z]+$|(?:^|\/)[^/]*\.config\.[a-z]+$/i;
const FAIL_LINE = /^FAIL\s+\S/m;
export const KINDS = ["state", "transition", "precondition", "postcondition", "invariant", "liveness"] as const;
export const LEVELS = ["exhaustive", "bounded", "sampled"] as const;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const GATE_CODE = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|php|lua|gd|scala|ex|exs|clj|dart|zig|sh|bash|sql)$/i;
const GATE_TEST = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$/i;
const dec = new TextDecoder();

/** One TSV cell as 100x writes it: tabs and line breaks become spaces. */
const cell = (v: unknown) => String(v ?? "").replace(/[\t\r\n]+/g, " ");

export function parseLedger(text: string): LedgerRow[] {
  return text
    .split("\n")
    .filter(Boolean)
    .slice(1)
    .map((line) => {
      const cells = line.split("\t");
      return Object.fromEntries(LEDGER_COLUMNS.map((name, i) => [name, cells[i] ?? ""])) as LedgerRow;
    });
}

export function ledgerTsv(rows: ReadonlyArray<Partial<LedgerRow>>): string {
  return [LEDGER_COLUMNS.join("\t"), ...rows.map((r) => LEDGER_COLUMNS.map((c) => cell(r[c])).join("\t"))].join("\n") + "\n";
}

export const splitCovers = (text: string) =>
  String(text ?? "")
    .split(",")
    .map((p) => p.trim().replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);

/** The files an entry names: the file itself, or every file under the folder (skipping 100x's skip dirs and dot names). */
function walk(files: readonly SandboxFile[], entry: string): string[] | null {
  if (files.some((f) => f.path === entry)) return [entry];
  const under = files.filter((f) => f.path.startsWith(`${entry}/`));
  if (under.length === 0) return null;
  return under.filter((f) => f.path.slice(entry.length + 1).split("/").every((part) => !SKIP_DIRS.has(part) && !part.startsWith("."))).map((f) => f.path);
}

/** 100x's covers hash: sha256 over every covered file's path, NUL, bytes, NUL, in path order; the first 16 hex. */
export function hashCovers(files: readonly SandboxFile[], covers: readonly string[]): { hash: string; files: number; missing: string[] } {
  const found: string[] = [];
  const missing: string[] = [];
  for (const entry of covers) {
    const got = walk(files, entry);
    if (got === null) missing.push(entry);
    else found.push(...got);
  }
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const h = createHash("sha256");
  const unique = [...new Set(found)].sort();
  for (const p of unique) h.update(`${p}\0`).update(byPath.get(p)!).update("\0");
  return { hash: h.digest("hex").slice(0, 16), files: found.length, missing };
}

/** The failing run on a planted bug: the named file (inside the artifact) or verify/red/<id>.txt, with a FAIL line. */
export function redProof(files: readonly SandboxFile[], row: Pick<LedgerRow, "id" | "red">): { ok: boolean; why: string } {
  const named = row.red;
  const p = named !== "" && !named.startsWith("/") && !named.split("/").includes("..") ? named : `verify/red/${row.id}.txt`;
  const f = files.find((x) => x.path === p);
  if (f === undefined) return { ok: false, why: "no failing run on a planted bug is on file" };
  if (!FAIL_LINE.test(dec.decode(f.bytes))) return { ok: false, why: "the red file has no FAIL line, so it does not show the check failing" };
  return { ok: true, why: "" };
}

export function rowState(files: readonly SandboxFile[], row: LedgerRow): { state: RowState; why: string } {
  if (row.kind === "waived") return { state: "waived", why: row.property };
  const now = hashCovers(files, splitCovers(row.covers));
  if (row.status === "broken") return { state: "broken", why: "the last run failed" };
  if (now.missing.length > 0) return { state: "stale", why: "a covered path is gone" };
  if (now.hash !== row.covers_hash) return { state: "stale", why: "the covered code changed after the last sync" };
  if (row.status !== "holds") return { state: "unchecked", why: "never run" };
  const red = redProof(files, row);
  if (!red.ok) return { state: "unproven", why: red.why };
  return { state: "holds", why: "" };
}

/** Rows whose covers name the file or a folder above it. */
export const covering = (rows: readonly LedgerRow[], file: string) => rows.filter((r) => splitCovers(r.covers).some((e) => file === e || file.startsWith(`${e}/`)));

/** Code a reader would expect a rule for: code files that are not tests, config or the ledger folder (100x changedCode). */
export function codeFiles(files: readonly SandboxFile[]): string[] {
  return files
    .map((f) => f.path)
    .filter((p) => CODE.test(p) && !TEST_FILE.test(p) && !p.startsWith("verify/") && !p.split("/").some((part) => SKIP_DIRS.has(part)))
    .sort();
}

/** The gate's code files: every source file that is not a test (no skip folders, no config exemption). */
export function gateCodeFiles(files: readonly SandboxFile[]): string[] {
  return files.map((f) => f.path).filter((p) => GATE_CODE.test(p) && !GATE_TEST.test(p)).sort();
}

/** Code files (gate rule) with no covering property. A waiver does not count here. */
export function noRule(files: readonly SandboxFile[], rows: readonly LedgerRow[]): string[] {
  const props = rows.filter((r) => r.kind !== "waived");
  return gateCodeFiles(files).filter((p) => covering(props, p).length === 0);
}

/** A row 100x itself would not accept: an id outside its pattern (capped at 64), an unknown kind or level. */
export function rowProblems(row: LedgerRow): string[] {
  const out: string[] = [];
  if (!ID.test(row.id)) out.push("id");
  if (row.kind !== "waived" && !(KINDS as readonly string[]).includes(row.kind)) out.push("kind");
  if (row.kind !== "waived" && !(LEVELS as readonly string[]).includes(row.level)) out.push("level");
  return out;
}

/** Every row's state, the code with NO RULE, and how many rows 100x would not accept (those are left out of states). */
export function readLedger(files: readonly SandboxFile[]): { rows: LedgerRow[]; states: RowView[]; no_rule: string[]; invalid: number } {
  const f = files.find((x) => x.path === LEDGER_FILE);
  const rows = f === undefined ? [] : parseLedger(dec.decode(f.bytes));
  const ok = rows.filter((r) => rowProblems(r).length === 0);
  return { rows, states: ok.map((r) => ({ id: r.id, kind: r.kind, ...rowState(files, r) })), no_rule: noRule(files, rows), invalid: rows.length - ok.length };
}
