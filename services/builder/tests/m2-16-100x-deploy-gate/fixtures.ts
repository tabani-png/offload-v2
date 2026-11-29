// m2-16 test fixtures: artifacts that carry a 100x ledger, a fake sandbox provider that answers the pinned 100x CLI's
// verify commands the way 100x 0.1.3 prints them, a scripted judge, and a harness with the real Gate100x wired in.
import { SandboxInfraError, type ExecResult, type Sandbox, type SandboxFile } from "../../src/sandbox/provider.ts";
import { Gate100x, type JudgeInput, type JudgePort, type JudgeResult } from "../../src/gate100x/gate.ts";
import { hashCovers, ledgerTsv, noRule, parseLedger, rowState, type LedgerRow } from "../../src/gate100x/ledger.ts";
import { GATE_CLI_ARGV } from "../../src/gate100x/pin.ts";
import { FakeProvider, harness, TENANT, file, type Harness, type WorkerScript } from "../p45a-build-loop/setup.ts";
import type { BuildConfig } from "../../src/config.ts";
import type { FrozenFix } from "../../src/fixes.ts";
import type { MemoryBuildStore } from "../../src/store.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const SLUG_TS = '// good slug\nexport const slug = (s: string) => s.trim().toLowerCase().replace(/\\s+/g, "-");\n';
export const SLUG_TEST = 'import { expect, test } from "bun:test";\nimport { slug } from "./slug.ts";\ntest("slug", () => expect(slug("A b")).toBe("a-b"));\n';
export const ROUTINE_JSON = '{"name":"slugify","steps":[]}\n';
export const RED_SLUG = "$ bun test slug.test.ts\nFAIL  slug-lower. postcondition, sampled, exit 1\n    planted bug: slug kept the capital letters\n";

export const toFiles = (m: Record<string, string>): SandboxFile[] => Object.entries(m).map(([p, t]) => file(p, t)).sort((a, b) => (a.path < b.path ? -1 : 1));
export const asText = (f: SandboxFile) => dec.decode(f.bytes);

/** A ledger row that holds over `covers` in `files` (hash computed on the files as they are). */
export function holdingRow(files: Record<string, string>, over: Partial<LedgerRow> = {}): LedgerRow {
  const covers = over.covers ?? "slug.ts";
  const id = over.id ?? "slug-lower";
  const h = hashCovers(toFiles(files), covers.split(",")).hash;
  return {
    id,
    kind: "postcondition",
    property: "slug returns lowercase text with single dashes for spaces",
    covers,
    covers_hash: h,
    command: "bun test slug.test.ts",
    level: "sampled",
    red: `verify/red/${id}.txt`,
    status: "holds",
    checked_at: "2026-11-29T12:00:00Z",
    commit: "no-commit",
    ran_hash: h,
    ...over,
  };
}

/** The winner's artifact: slug.ts, its test, routine.json, and a 100x ledger whose one property holds. */
export function ledgerArtifact(o: { rows?: (code: Record<string, string>) => LedgerRow[]; red?: Record<string, string> | null; extra?: Record<string, string>; code?: Record<string, string> } = {}): Record<string, string> {
  const code: Record<string, string> = o.code ?? { "slug.ts": SLUG_TS, "slug.test.ts": SLUG_TEST, "routine.json": ROUTINE_JSON };
  const rows = o.rows ? o.rows(code) : [holdingRow(code)];
  const red = o.red === null ? {} : (o.red ?? { "verify/red/slug-lower.txt": RED_SLUG });
  return { ...code, "verify/ledger.tsv": ledgerTsv(rows), "verify/history.tsv": "ts\tid\tevent\tcommit\thash\tnote\tresult\n", ...red, ...(o.extra ?? {}) };
}

// ---- the 100x CLI, as the fake sandbox answers it --------------------------------------------------------------

export type CliAnswer = (a: { sub: string; argv: string[]; work: Map<string, Uint8Array> }) => ExecResult | undefined;

const workFiles = (work: Map<string, Uint8Array>): SandboxFile[] => [...work].map(([path, bytes]) => ({ path, bytes })).sort((a, b) => (a.path < b.path ? -1 : 1));

/** What 100x 0.1.3 prints for verify run / status / cover (line shapes copied from lib/commands/verify.mjs). */
export function emulateCli(argv: string[], work: Map<string, Uint8Array>): ExecResult {
  const files = workFiles(work);
  const ledger = work.get("verify/ledger.tsv");
  const rows = ledger === undefined ? [] : parseLedger(dec.decode(ledger));
  const sub = argv[GATE_CLI_ARGV.length + 1];
  const out = (stdout: string, exit: number): ExecResult => ({ exit, stdout, stderr: "", timed_out: false });
  if (sub === "run") return out(rows.filter((r) => r.kind !== "waived").map((r) => `$ ${r.command}\npass  ${r.id}. ${r.kind}, ${r.level}, exit 0`).join("\n") + "\n", 0);
  if (sub === "status") {
    if (rows.length === 0) return out("The ledger is empty. No rule covers this code.\n", 1);
    let needs = 0;
    const lines = rows.map((r) => {
      const { state, why } = rowState(files, r);
      if (state !== "holds" && state !== "waived") needs++;
      return `${state.padEnd(9)}  ${r.id}  ${r.kind}, ${r.level}  ${state === "holds" ? r.property : why}`;
    });
    return out(lines.join("\n") + "\n", needs ? 1 : 0);
  }
  if (sub === "cover") {
    const asked = argv.slice(GATE_CLI_ARGV.length + 2).filter((x, i, xs) => x !== "--root" && xs[i - 1] !== "--root");
    const missing = new Set(noRule(files, rows));
    const lines = asked.map((f) => (missing.has(f) ? `NO RULE  ${f}` : `covered  ${f}  by ${rows.map((r) => r.id).join(", ")}`));
    return out(lines.join("\n") + "\n", lines.some((l) => l.startsWith("NO RULE")) ? 2 : 0);
  }
  return out("unknown verify command\n", 1);
}

/** FakeProvider that answers the pinned CLI argv (node /check/100x/bin/100x.mjs verify ...) and records it. */
export class GateFakeProvider extends FakeProvider {
  cli: CliAnswer = () => undefined;
  /** Throw a provider outage on the gate sandbox only. */
  gateOutage = false;
  readonly cliCalls: Array<{ sandbox: string; argv: string[]; cwd: string; env: Record<string, string>; harness: boolean }> = [];
  override async create(spec: Parameters<FakeProvider["create"]>[0]): Promise<Sandbox> {
    if (this.gateOutage && spec.image === GATE_IMAGE) throw new SandboxInfraError("provider down");
    return super.create(spec);
  }
  override async exec(s: Sandbox, o: { argv: string[]; cwd: string; stdin?: string; env?: Record<string, string>; timeout_ms: number; harness?: boolean }): Promise<ExecResult> {
    if (o.argv[0] !== GATE_CLI_ARGV[0] || o.argv[1] !== GATE_CLI_ARGV[1]) return super.exec(s, o);
    const f = this.sandboxes.find((x) => x.id === s.id)!;
    f.execs.push({ argv: o.argv, stdin: o.stdin, env: o.env ?? {}, harness: o.harness === true });
    this.cliCalls.push({ sandbox: s.id, argv: o.argv, cwd: o.cwd, env: o.env ?? {}, harness: o.harness === true });
    const sub = o.argv[GATE_CLI_ARGV.length + 1] ?? "";
    return this.cli({ sub, argv: o.argv, work: f.work }) ?? emulateCli(o.argv, f.work);
  }
  gateSandboxes() {
    return this.sandboxes.filter((x) => x.spec.image === GATE_IMAGE);
  }
}

// ---- the judge ---------------------------------------------------------------------------------------------------

export const READY: JudgeResult = { status: "reviewed", model: "judge-model-b", models: ["judge-model-b"], rounds: 3, last_word: "ready", spent_usd4: 1_200, note: "Three rounds, the last said ready to ship." };

export class FakeJudge implements JudgePort {
  readonly calls: JudgeInput[] = [];
  constructor(public result: JudgeResult | (() => Promise<JudgeResult>) = READY) {}
  async judge(i: JudgeInput): Promise<JudgeResult> {
    this.calls.push(structuredClone(i));
    return typeof this.result === "function" ? this.result() : structuredClone(this.result);
  }
}

/** The pinned CLI as the tests hand it to the gate: one marker file under /check/100x. */
export const FAKE_CLI: SandboxFile[] = [{ path: "100x/bin/100x.mjs", bytes: enc.encode("// 100x 0.1.3 (test stand-in)\n") }];
export const GATE_IMAGE = "offload/gate-test:node22";

export interface GateHarness extends Harness {
  provider: GateFakeProvider;
  judge: FakeJudge;
  gate: Gate100x;
}

/** The p45a harness with the real Gate100x (fake sandbox, fake judge) instead of setup.ts's passing gate. */
export function gateHarness(scripts: WorkerScript[] = [{ files: ledgerArtifact() }], o: { judge?: JudgePort; config?: Partial<BuildConfig>; fix?: FrozenFix } = {}): GateHarness {
  const h = harness(scripts, { config: { gate_image: GATE_IMAGE, worker_models: ["builder-model-a"], ...(o.config ?? {}) }, ...(o.fix ? { fix: o.fix } : {}) });
  // Same FakeProvider state, now with the CLI answers: swap the provider everywhere it is used.
  const provider = Object.assign(new GateFakeProvider(h.provider.verdict), {});
  const judge = (o.judge as FakeJudge | undefined) ?? new FakeJudge();
  (h.worker as unknown as { provider: FakeProvider }).provider = provider;
  const gate = new Gate100x({ provider, cli: async () => FAKE_CLI, judge, store: h.store, config: h.deps.config, now: h.deps.now });
  h.deps.provider = provider;
  h.deps.gate = gate;
  return { ...h, provider, judge: judge as FakeJudge, gate };
}

/** A queued build row, so the gate's judge reservation has a build to reserve against. */
export async function queuedBuild(store: MemoryBuildStore, id = "0193a6f2-00ff-7000-8000-000000000000") {
  await store.insertQueued({ tenant_id: TENANT, id, fix_id: "fix_slugify", brief_id: "brief_slugify", cap_usd4: 40_000, fanout_workers: 1, bound_hashes: { held_out_hash: id } }, 0, 1e12);
  return id;
}
