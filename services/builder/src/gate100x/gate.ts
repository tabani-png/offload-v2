// The 100x gate (slice m2-16, ADR 0040): the deploy gate on the OK, build path. It runs after the winner's frozen check
// set and held-out check passed in fresh verification sandboxes, never instead of them, and before the build is ready
// to ship. Order, each step only when the ones before passed:
//
//   1. target    the gate reads only the winner's artifact and BUILD.md. Paths shaped like observer frames, OCR, session
//                stores or Offload's local data are refused before anything runs (privacy boundary).
//   2. hatches   100x's escape hatches are refused on an approved build: "no verification" in the brief, any .100x/ run
//                folder in the artifact, verify.enabled or review.enabled false, a mockup run.
//   1b.          ...and any file holding a fixture token (fixture data copied by the worker) or under fixtures/.
//   3. ledger    Offload's own reading of verify/ledger.tsv (ledger.ts): every row one 100x would accept, at least one
//                property, every property holds (not stale, broken, unchecked or never failed on a planted bug), and no
//                code file (the gate's strict rule) with NO RULE. The planted-bug proof is the worker's own red file:
//                the gate checks it is there with a FAIL line, it does not re-plant the bug (ADR 0040, Consequences).
//   4. CLI       the pinned 100x CLI (pin.ts) in a fresh verification sandbox: network denied, no credentials, the
//                artifact in /work, the CLI read-only in /check/100x. `verify run` re-runs every property there,
//                `verify status` must say holds for exactly the rows Offload read, `verify cover` must find no NO RULE.
//   5. judge     a second model, through the model router, after the ledger is clean. Its cap is reserved first. No
//                second model, or one that cannot be reached, is UNREVIEWED; UNREVIEWED, not ready and a self-review
//                (a judge on a model that built it) all block.
//
// decideGate is the one decision, in code. The words a build shows are fixed here; no path, id or model text.
import type { Brief } from "../checks.ts";
import type { BuildConfig } from "../config.ts";
import type { ModelPort } from "../model.ts";
import { SandboxInfraError, type Sandbox, type SandboxFile, type SandboxProvider, type SandboxSpec } from "../sandbox/provider.ts";
import type { BuildStore } from "../store.ts";
import { gateCodeFiles, readLedger, type RowState } from "./ledger.ts";
import { GATE_CLI_ARGV, HUNDREDX_PIN } from "./pin.ts";

// ---- the judge ----------------------------------------------------------------------------------------------------

export interface JudgeInput {
  tenant_id: string;
  build_id: string;
  /** BUILD.md: the masked brief as the worker read it. */
  brief_md: string;
  /** The winner's artifact. Nothing else is sent. */
  files: SandboxFile[];
  rounds: number;
  cap_usd4: number;
}

export interface JudgeResult {
  /** reviewed: a second model judged it. unreviewed: none could, and the note says why. */
  status: "reviewed" | "unreviewed";
  /** The model of the last round. */
  model: string | null;
  /** Every round's model, in order: each one must be a second model. */
  models: string[];
  rounds: number;
  last_word: "ready" | "not_ready" | null;
  spent_usd4: number;
  note: string;
}

export interface JudgePort {
  judge(i: JudgeInput): Promise<JudgeResult>;
}

const unreviewed = (note: string, spent_usd4 = 0): JudgeResult => ({ status: "unreviewed", model: null, models: [], rounds: 0, last_word: null, spent_usd4, note });

/** The default judge until a router route is configured: no second model, so every build is UNREVIEWED. */
export const noSecondModel: JudgePort = {
  async judge() {
    return unreviewed("no second model is reachable");
  },
};

/** 100x's judge question (skills/100x-judge, lib/review.mjs), for a routine instead of a prototype. */
export const JUDGE_QUESTION =
  "Another AI model built this tool and thinks it is good. Its owner is about to decide whether to run it on their real accounts. Your question: is this ready to ship? Be brutal. Do not soften, balance or praise to be polite. Every flaw you miss comes back as a wrong row, a wrong email or a lost hour. You see differently from the model that built it. Use that.";
const LENSES = ["the code and how it behaves", "whether it does what the brief asks, for the person it is for", "the ship test, over everything"];
const lensFor = (r: number, total: number) => (r === total - 1 ? LENSES[2]! : LENSES[Math.min(r, 1)]!);
const VERDICT = /^\s*Verdict:\s*(ready to ship|not ready)\b/gim;
const MAX_PROMPT_FILE_BYTES = 32 * 1024;
/** The whole artifact must fit in one prompt; a judge never rules on part of it. */
const MAX_PROMPT_BYTES = 128 * 1024;

/**
 * The second-model judge through the model router's `judge_100x` route (never a model id here; the router picks a
 * model from another vendor than the builder's and masks). Rounds move from the code, to the brief, to the ship test;
 * the first round that does not end "Verdict: ready to ship" ends the judging not ready. A router that cannot answer,
 * or an artifact too big to show whole, is UNREVIEWED. Each call carries what is left of the cap (`max_usd4`); the
 * spend is what the router reports, and a call with no reported cost is billed the rest of the cap and ends the judging.
 */
export function routerJudge(model: ModelPort): JudgePort {
  return {
    async judge(i) {
      const dec = new TextDecoder("utf-8", { fatal: true });
      const total = i.files.reduce((t, f) => t + f.bytes.length, 0);
      if (total > MAX_PROMPT_BYTES || i.files.some((f) => f.bytes.length > MAX_PROMPT_FILE_BYTES)) return unreviewed("the artifact is too big for the judge to read whole");
      const shown = i.files.map((f) => {
        let text: string;
        try {
          text = dec.decode(f.bytes);
        } catch {
          text = "(not text)";
        }
        return `--- ${f.path}\n${text}`;
      });
      const models: string[] = [];
      let spent = 0;
      const said = (r: number, last_word: "ready" | "not_ready", note: string): JudgeResult => ({ status: "reviewed", model: models.at(-1) ?? null, models, rounds: r, last_word, spent_usd4: spent, note });
      for (let r = 0; r < i.rounds; r++) {
        const left = i.cap_usd4 - spent;
        if (left <= 0) return said(r, "not_ready", "the judge's cap ran out before every round was held");
        let out: { text: string; model: string; usd4?: number };
        try {
          out = await model.complete({
            route: "judge_100x",
            system: "You are the 100x judge. End with exactly one line: Verdict: ready to ship, or Verdict: not ready.",
            prompt: [JUDGE_QUESTION, `Round ${r + 1} of ${i.rounds}. Look at ${lensFor(r, i.rounds)}.`, "## BUILD.md", i.brief_md, "## The artifact", ...shown].join("\n\n"),
            max_tokens: 4_000,
            max_usd4: left,
          });
        } catch {
          return models.length === 0 ? unreviewed("no second model was reachable", spent) : said(r, "not_ready", "the judge stopped answering before every round was held");
        }
        models.push(out.model);
        const priced = typeof out.usd4 === "number" && Number.isFinite(out.usd4) && out.usd4 >= 0;
        spent += priced ? Math.round(out.usd4!) : left;
        if (!priced) return said(r + 1, "not_ready", "the router did not report the judge's cost");
        const word = [...out.text.matchAll(VERDICT)].map((m) => m[1]!.toLowerCase()).at(-1);
        if (word !== "ready to ship") return said(r + 1, "not_ready", word === undefined ? "the judge gave no verdict line" : "the judge said not ready");
        if (spent >= i.cap_usd4 && r < i.rounds - 1) return said(r + 1, "not_ready", "the judge's cap ran out before every round was held");
      }
      return said(i.rounds, "ready", "every round said ready to ship");
    },
  };
}

// ---- the decision ---------------------------------------------------------------------------------------------------

export type BlockCode =
  | "target_refused"
  | "escape_hatch"
  | "ledger_empty"
  | "ledger_invalid"
  | "property_stale"
  | "property_broken"
  | "property_unproven"
  | "property_unchecked"
  | "no_rule"
  | "cli_failed"
  | "cli_unavailable"
  | "cli_disagrees"
  | "unreviewed"
  | "judge_not_ready"
  | "self_review";

/** Fixed plain words per block, the only text a refused build shows. */
export const BLOCK_WORDS: Readonly<Record<BlockCode, string>> = Object.freeze({
  target_refused: "The artifact holds files the 100x gate may not read (screen frames, OCR or session data).",
  escape_hatch: "The build tried to switch 100x verification or its judge off.",
  ledger_empty: "The 100x ledger is empty: no property of the code was recorded.",
  ledger_invalid: "The 100x ledger has a row 100x would not accept (its id, kind or level).",
  property_stale: "A 100x property is stale: the code it covers changed after its last sync.",
  property_broken: "A 100x property is broken: its last check failed.",
  property_unproven: "A 100x property never failed on a planted bug, so it proves nothing yet.",
  property_unchecked: "A 100x property was never run.",
  no_rule: "Some code has no 100x property (NO RULE).",
  cli_failed: "The pinned 100x CLI failed a property in a fresh sandbox.",
  cli_unavailable: "The pinned 100x CLI could not be loaded or run, so the ledger was not checked in a fresh sandbox.",
  cli_disagrees: "The pinned 100x CLI and Offload read the ledger differently.",
  unreviewed: "UNREVIEWED: no second model judged this build, so it is not ready to ship.",
  judge_not_ready: "The second-model judge said it is not ready to ship.",
  self_review: "The judge was not shown to be a second model (a model that built it, or no builder models configured), so it was a self-review.",
});

export interface CliReport {
  run_exit: number | null;
  status_exit: number | null;
  status: Array<{ id: string; state: RowState }>;
  cover_exit: number | null;
  no_rule: string[];
}

export interface GateReport {
  target: string[];
  escape: string[];
  ledger: { rows: Array<{ id: string; kind: string; state: RowState }>; no_rule: string[]; invalid?: number } | null;
  cli: CliReport | null;
  judge: JudgeResult | null;
}

export interface GateBlock {
  code: BlockCode;
  words: string;
}

const STATE_BLOCK: Partial<Record<RowState, BlockCode>> = { stale: "property_stale", broken: "property_broken", unproven: "property_unproven", unchecked: "property_unchecked" };
const block = (code: BlockCode): GateBlock => ({ code, words: BLOCK_WORDS[code] });
const uniq = (xs: GateBlock[]) => xs.filter((x, i) => xs.findIndex((y) => y.code === x.code) === i);

/** Steps 1 to 3: what blocks before the CLI runs. */
function beforeCli(r: GateReport): GateBlock[] {
  const out: GateBlock[] = [];
  if (r.target.length > 0) out.push(block("target_refused"));
  if (r.escape.length > 0) out.push(block("escape_hatch"));
  if (out.length > 0) return out;
  const rows = r.ledger?.rows ?? [];
  if ((r.ledger?.invalid ?? 0) > 0) out.push(block("ledger_invalid"));
  if (rows.filter((x) => x.kind !== "waived").length === 0) out.push(block("ledger_empty"));
  for (const x of rows) {
    const c = x.kind === "waived" ? undefined : STATE_BLOCK[x.state];
    if (c !== undefined) out.push(block(c));
  }
  if ((r.ledger?.no_rule.length ?? 0) > 0) out.push(block("no_rule"));
  return uniq(out);
}

/** Step 4: the CLI's answer, checked against Offload's reading. */
function fromCli(r: GateReport): GateBlock[] {
  const c = r.cli;
  if (c === null) return [block("cli_unavailable")];
  const out: GateBlock[] = [];
  if (c.run_exit !== 0) out.push(block("cli_failed"));
  const mine = (r.ledger?.rows ?? []).map((x) => `${x.id}:${x.state}`).sort();
  const theirs = c.status.map((x) => `${x.id}:${x.state}`).sort();
  if (c.status_exit !== 0 || mine.length !== theirs.length || mine.some((x, i) => x !== theirs[i])) out.push(block("cli_disagrees"));
  if (c.cover_exit !== 0 || c.no_rule.length > 0) out.push(block("no_rule"));
  return uniq(out);
}

/** Same model, or a dated or suffixed alias of it ("m" and "m-20261101"). */
const sameModel = (a: string, b: string) => a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);

/** Step 5: the judge. UNREVIEWED is never a pass; nor is a judge not shown to be a second model. */
function fromJudge(r: GateReport, worker_models: readonly string[]): GateBlock[] {
  const j = r.judge;
  if (j === null || j.status !== "reviewed") return [block("unreviewed")];
  const seen = [...(Array.isArray(j.models) ? j.models : []), j.model];
  if (worker_models.length === 0 || seen.some((m) => typeof m !== "string" || m.trim() === "" || worker_models.some((w) => sameModel(m, w)))) return [block("self_review")];
  if (j.last_word !== "ready") return [block("judge_not_ready")];
  return [];
}

/** The gate's one decision. Passes only when every step ran and passed. */
export function decideGate(r: GateReport, o: { worker_models: readonly string[] }): { ok: boolean; blocks: GateBlock[] } {
  let blocks = beforeCli(r);
  if (blocks.length === 0) blocks = fromCli(r);
  if (blocks.length === 0) blocks = fromJudge(r, o.worker_models);
  return { ok: blocks.length === 0, blocks };
}

// ---- escape hatches and the privacy boundary --------------------------------------------------------------------

export type HatchCode = "no_verification_in_brief" | "run_folder_in_artifact" | "verify_disabled" | "review_disabled" | "mockup";
const NO_VERIFICATION = /\bno[\s_-]+verif(?:y|ication)\b/i;
const inRunFolder = (p: string) => p.startsWith(".100x/") || p.includes("/.100x/");

/** 100x's ways to switch verification or the judge off. None is honored on an approved Offload build. */
export function escapeHatches(brief: Brief, files: readonly SandboxFile[]): HatchCode[] {
  const out = new Set<HatchCode>();
  const text = [brief.title, ...brief.inputs, ...brief.outputs, ...brief.acceptance, ...brief.capabilities].join("\n");
  if (NO_VERIFICATION.test(text)) out.add("no_verification_in_brief");
  const dec = new TextDecoder();
  for (const f of files.filter((x) => inRunFolder(x.path))) {
    out.add("run_folder_in_artifact");
    let v: unknown;
    try {
      v = JSON.parse(dec.decode(f.bytes));
    } catch {
      continue;
    }
    const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, Record<string, unknown> | unknown>;
    const sect = (k: string) => (typeof o[k] === "object" && o[k] !== null ? (o[k] as Record<string, unknown>) : {});
    if (f.path.endsWith("config.json")) {
      if (sect("verify")["enabled"] === false) out.add("verify_disabled");
      if (sect("review")["enabled"] === false) out.add("review_disabled");
    }
    if (f.path.endsWith("run.json") && o["mode"] === "mockup") out.add("mockup");
  }
  return [...out];
}

/** Folders and file kinds that hold observer frames, OCR, session stores or Offload's local data. Never gate targets. */
const REFUSED_DIRS = new Set([".offload", "fixtures", "frames", "keyframes", "ocr", "observations", "observation_texts", "sessions", "session-store", "session_store", "screenshots", "recordings"]);
const REFUSED_FILES = /\.(?:png|jpe?g|heic|heif|gif|webp|bmp|tiff?|mov|mp4|sqlite3?|db|realm)$/i;

/** A fixture token (`tok_` + 12 hex, ADR 0027): its presence means fixture data was copied into the artifact. */
const FIXTURE_TOKEN = /\btok_[0-9a-f]{12}\b/;

/** Artifact files the gate refuses to read (and so never sends to the sandbox or the judge): paths shaped like
 * observer frames, OCR, session stores, local data or fixtures, and any file that holds a fixture token. */
export function targetProblems(files: readonly SandboxFile[]): string[] {
  const dec = new TextDecoder();
  return files
    .filter((f) => {
      const parts = f.path.split("/");
      return parts.slice(0, -1).some((d) => REFUSED_DIRS.has(d.toLowerCase())) || REFUSED_FILES.test(f.path) || FIXTURE_TOKEN.test(dec.decode(f.bytes));
    })
    .map((f) => f.path);
}

// ---- the gate --------------------------------------------------------------------------------------------------------

export interface GateInput {
  tenant_id: string;
  build_id: string;
  brief: Brief;
  brief_md: string;
  /** The winner's artifact, as the fresh verification sandboxes ran it. */
  artifact: SandboxFile[];
  /** `offload-build-<build_id>`: the reaper's handle. */
  tag: string;
  /** Settled plus reserved may not pass this (the build cap minus the checks reserve). */
  ceiling_usd4: number;
}

export interface Gate100xReceipt {
  verdict: "ready" | "blocked";
  pin: { version: string; commit: string };
  blocks: BlockCode[];
  ledger: { properties: number; holds: number; rows: Array<{ id: string; kind: string; state: RowState }> };
  judge: { status: JudgeResult["status"]; model: string | null; rounds: number; last_word: JudgeResult["last_word"] } | null;
}

export interface GateOutcome {
  ok: boolean;
  /** A provider outage on the gate sandbox: not a verdict (ADR 0031). */
  infra: boolean;
  /** No room under the build cap for the judge's reservation. */
  capped: boolean;
  /** Fixed plain words for the build's note. */
  words: string;
  receipt: Gate100xReceipt;
  spent_usd4: number;
}

export interface DeployGate {
  run(i: GateInput): Promise<GateOutcome>;
}

export interface Gate100xDeps {
  provider: SandboxProvider;
  /** The pinned CLI's files for /check (pinnedCliFiles over the verified release file). */
  cli: () => Promise<SandboxFile[]>;
  judge: JudgePort;
  store: BuildStore;
  config: BuildConfig;
  now: () => number;
}

const STATUS_LINE = /^(holds|stale|broken|unproven|unchecked|waived)\s+(\S+)(?:\s|$)/;
const NO_RULE_LINE = /^NO RULE\s+(.+?)\s*$/;

export class Gate100x implements DeployGate {
  constructor(private readonly d: Gate100xDeps) {}

  async run(i: GateInput): Promise<GateOutcome> {
    const cfg = this.d.config;
    const r: GateReport = { target: targetProblems(i.artifact), escape: [], ledger: null, cli: null, judge: null };
    let spent = 0;
    const end = (flags: { infra?: boolean; capped?: boolean } = {}): GateOutcome => {
      const dec = decideGate(r, { worker_models: cfg.worker_models });
      const ok = dec.ok && flags.infra !== true && flags.capped !== true;
      const rows = r.ledger?.rows ?? [];
      const props = rows.filter((x) => x.kind !== "waived");
      const receipt: Gate100xReceipt = {
        verdict: ok ? "ready" : "blocked",
        pin: { version: HUNDREDX_PIN.version, commit: HUNDREDX_PIN.commit },
        blocks: dec.blocks.map((b) => b.code),
        ledger: { properties: props.length, holds: props.filter((x) => x.state === "holds").length, rows },
        judge: r.judge === null ? null : { status: r.judge.status, model: r.judge.model, rounds: r.judge.rounds, last_word: r.judge.last_word },
      };
      return { ok, infra: flags.infra === true, capped: flags.capped === true, words: dec.blocks.map((b) => b.words).join(" "), receipt, spent_usd4: spent };
    };

    // 1, 2: what the gate may read, and the escape hatches.
    if (r.target.length > 0) return end();
    r.escape = escapeHatches(i.brief, i.artifact);
    if (r.escape.length > 0) return end();
    // 3: Offload's own reading of the ledger.
    const led = readLedger(i.artifact);
    r.ledger = { rows: led.states.map(({ id, kind, state }) => ({ id, kind, state })), no_rule: led.no_rule, invalid: led.invalid };
    if (beforeCli(r).length > 0) return end();

    // 4: the pinned CLI in a fresh verification sandbox.
    const cli = await this.runCli(i);
    if (cli === "infra") return end({ infra: true });
    // null: the CLI could not be loaded or run (cli_unavailable).
    r.cli = cli;
    if (fromCli(r).length > 0) return end();

    // 5: the judge, its cap reserved first.
    const call_id = `judge:${i.build_id}`;
    const room = await this.d.store.reserve({ tenant_id: i.tenant_id, build_id: i.build_id, attempt_id: "judge", call_id, kind: "model", usd4: cfg.judge_cap_usd4, ceiling_usd4: i.ceiling_usd4 }, this.d.now());
    if (!room) return end({ capped: true });
    try {
      r.judge = await this.d.judge.judge({ tenant_id: i.tenant_id, build_id: i.build_id, brief_md: i.brief_md, files: i.artifact, rounds: cfg.judge_rounds, cap_usd4: cfg.judge_cap_usd4 });
    } catch {
      r.judge = unreviewed("the judge could not be reached");
    } finally {
      spent = Math.max(0, Math.round(r.judge?.spent_usd4 ?? 0));
      await this.d.store.settle({ tenant_id: i.tenant_id, build_id: i.build_id, call_id, idempotency_key: call_id, scope: "build", usd4: spent, model: r.judge?.model ?? null }, this.d.now()).catch(() => undefined);
    }
    return end();
  }

  private async runCli(i: GateInput): Promise<CliReport | null | "infra"> {
    const cfg = this.d.config;
    const p = this.d.provider;
    // Three CLI commands share the sandbox, each with gate_wall_ms.
    const spec: SandboxSpec = { image: cfg.gate_image, vcpu: 1, memory_mb: 2048, wall_ms: 3 * cfg.gate_wall_ms, network_allowlist: [], env: {}, tag: i.tag, role: "verification" };
    let sb: Sandbox | null = null;
    try {
      const cliFiles = await this.d.cli();
      sb = await p.create(spec);
      const box = sb;
      await p.putFiles(box, "work", i.artifact);
      await p.putFiles(box, "check", cliFiles.map((f) => ({ path: f.path, bytes: f.bytes, mode: 0o444 })));
      const verify = (args: string[]) => p.exec(box, { argv: [...GATE_CLI_ARGV, "verify", ...args], cwd: "/work", env: { NO_COLOR: "1" }, timeout_ms: cfg.gate_wall_ms });
      const exitOf = (x: { exit: number | null; timed_out: boolean }) => (x.timed_out ? null : x.exit);
      const run = await verify(["run", "--root", "/work"]);
      const status = await verify(["status", "--root", "/work"]);
      const code = gateCodeFiles(i.artifact);
      // "--": a file name can never be read as an option.
      const cover = code.length > 0 ? await verify(["cover", "--root", "/work", "--", ...code]) : { exit: 0, stdout: "", stderr: "", timed_out: false };
      const lines = (s: string) => s.split("\n");
      return {
        run_exit: exitOf(run),
        status_exit: exitOf(status),
        status: lines(status.stdout).flatMap((l) => {
          const m = STATUS_LINE.exec(l);
          return m === null ? [] : [{ id: m[2]!, state: m[1] as RowState }];
        }),
        cover_exit: exitOf(cover),
        no_rule: lines(cover.stdout).flatMap((l) => {
          const m = NO_RULE_LINE.exec(l);
          return m === null ? [] : [m[1]!];
        }),
      };
    } catch (e) {
      return e instanceof SandboxInfraError ? "infra" : null;
    } finally {
      if (sb !== null) await p.destroy(sb).catch(() => undefined);
    }
  }
}

/** The deploy approval's check: the ready receipt carries a passing 100x gate. */
export function gatePassed(receipt: unknown): boolean {
  if (typeof receipt !== "object" || receipt === null) return false;
  const g = (receipt as Record<string, unknown>)["gate_100x"] as Partial<Gate100xReceipt> | undefined;
  if (typeof g !== "object" || g === null) return false;
  if (g.verdict !== "ready" || g.pin?.version !== HUNDREDX_PIN.version || g.pin?.commit !== HUNDREDX_PIN.commit) return false;
  if (Array.isArray(g.blocks) && g.blocks.length > 0) return false;
  const rows = Array.isArray(g.ledger?.rows) ? g.ledger.rows : null;
  if (rows === null) return false;
  const props = rows.filter((x) => x.kind !== "waived");
  if (props.length < 1 || props.some((x) => x.state !== "holds") || g.ledger?.properties !== props.length || g.ledger?.holds !== props.length) return false;
  return g.judge?.status === "reviewed" && g.judge.last_word === "ready";
}
