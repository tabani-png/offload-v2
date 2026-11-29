// CLI, JUDGE, UNREVIEWED, HATCH, PRIVACY: the Gate100x itself, on a fake sandbox provider and a scripted judge.
import { describe, expect, test } from "bun:test";
import { buildConfig } from "../../src/config.ts";
import { decideGate, escapeHatches, Gate100x, noSecondModel, routerJudge, targetProblems, type GateInput } from "../../src/gate100x/gate.ts";
import { GATE_CLI_ARGV, GATE_CLI_DIR, PinMismatch } from "../../src/gate100x/pin.ts";
import type { ModelRequest } from "../../src/model.ts";
import { MemoryBuildStore } from "../../src/store.ts";
import { BRIEF, TENANT } from "../p45a-build-loop/setup.ts";
import { asText, FAKE_CLI, FakeJudge, GATE_IMAGE, GateFakeProvider, holdingRow, ledgerArtifact, queuedBuild, READY, toFiles } from "./fixtures.ts";

const BRIEF_MD = "# Turn a title into a URL slug\n\n## It must\n- lowercase\n";

async function setup(o: { judge?: FakeJudge | typeof noSecondModel; worker_models?: string[]; judge_cap_usd4?: number } = {}) {
  const store = new MemoryBuildStore();
  const build_id = await queuedBuild(store);
  const provider = new GateFakeProvider();
  const judge = (o.judge ?? new FakeJudge()) as FakeJudge;
  const config = buildConfig({ gate_image: GATE_IMAGE, worker_models: o.worker_models ?? ["builder-model-a"], ...(o.judge_cap_usd4 === undefined ? {} : { judge_cap_usd4: o.judge_cap_usd4 }) });
  const gate = new Gate100x({ provider, cli: async () => FAKE_CLI, judge, store, config, now: () => 0 });
  const input = (artifact: Record<string, string>, over: Partial<GateInput> = {}): GateInput => ({ tenant_id: TENANT, build_id, brief: BRIEF, brief_md: BRIEF_MD, artifact: toFiles(artifact), tag: `offload-build-${build_id}`, ceiling_usd4: 37_000, ...over });
  return { store, build_id, provider, judge, gate, input, config };
}

describe("m2-16 pinned CLI in a fresh sandbox", () => {
  test("CLI: the pinned CLI runs verify run, status and cover in a fresh verification sandbox with exact argv", async () => {
    const s = await setup();
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(true);
    const argvs = s.provider.cliCalls.map((c) => c.argv);
    expect(argvs).toEqual([
      [...GATE_CLI_ARGV, "verify", "run", "--root", "/work"],
      [...GATE_CLI_ARGV, "verify", "status", "--root", "/work"],
      [...GATE_CLI_ARGV, "verify", "cover", "--root", "/work", "--", "slug.ts"],
    ]);
    expect(GATE_CLI_ARGV).toEqual(["node", `${GATE_CLI_DIR}/bin/100x.mjs`]);
    expect(s.provider.cliCalls.every((c) => c.cwd === "/work" && c.harness === false)).toBe(true);
  });

  test("CLI: the gate sandbox is fresh, has no network and no credentials, carries the CLI read-only and is destroyed", async () => {
    const s = await setup();
    await s.gate.run(s.input(ledgerArtifact()));
    const sbs = s.provider.gateSandboxes();
    expect(sbs).toHaveLength(1);
    const sb = sbs[0]!;
    expect(sb.spec).toMatchObject({ image: GATE_IMAGE, role: "verification", network_allowlist: [], env: {} });
    expect(sb.destroyed).toBe(true);
    expect([...sb.check.keys()]).toEqual(["100x/bin/100x.mjs"]);
    expect([...sb.modes.values()].every((m) => (m & 0o222) === 0)).toBe(true);
    for (const c of s.provider.cliCalls) for (const k of Object.keys(c.env)) expect(["LANG", "TZ", "NO_COLOR"]).toContain(k);
  });

  test("CLI: a property that fails when the CLI runs it blocks the build", async () => {
    const s = await setup();
    s.provider.cli = ({ sub }) => (sub === "run" ? { exit: 1, stdout: "$ bun test slug.test.ts\nFAIL  slug-lower. postcondition, sampled, exit 1\n", stderr: "", timed_out: false } : undefined);
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("failed a property in a fresh sandbox");
    expect(s.judge.calls).toHaveLength(0);
  });

  test("CLI: a CLI status that disagrees with Offload's reading of the ledger blocks the build", async () => {
    const s = await setup();
    s.provider.cli = ({ sub }) => (sub === "status" ? { exit: 1, stdout: "stale      slug-lower  postcondition, sampled  the covered code changed after the last sync\n", stderr: "", timed_out: false } : undefined);
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(s.judge.calls).toHaveLength(0);
    // a status that names a row Offload did not read also disagrees, even with exit 0
    s.provider.cli = ({ sub }) => (sub === "status" ? { exit: 0, stdout: "holds      slug-lower  ok\nholds      other  ok\n", stderr: "", timed_out: false } : undefined);
    expect((await s.gate.run(s.input(ledgerArtifact()))).ok).toBe(false);
  });

  test("CLI: NO RULE from the CLI's cover blocks the build", async () => {
    const s = await setup();
    s.provider.cli = ({ sub }) => (sub === "cover" ? { exit: 2, stdout: "NO RULE  slug.ts\n", stderr: "", timed_out: false } : undefined);
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("NO RULE");
  });

  test("CLI: a provider outage on the gate sandbox is infra, not a verdict, and the judge never runs", async () => {
    const s = await setup();
    s.provider.gateOutage = true;
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out).toMatchObject({ ok: false, infra: true });
    expect(s.judge.calls).toHaveLength(0);
  });
});

describe("m2-16 judge", () => {
  test("JUDGE: the judge runs only after the ledger is clean and the CLI agrees", async () => {
    const s = await setup();
    await s.gate.run(s.input(ledgerArtifact({ red: null })));
    expect(s.judge.calls).toHaveLength(0);
    expect(s.provider.cliCalls).toHaveLength(0);
    const ok = await s.gate.run(s.input(ledgerArtifact()));
    expect(ok.ok).toBe(true);
    expect(s.judge.calls).toHaveLength(1);
    expect(s.judge.calls[0]).toMatchObject({ tenant_id: TENANT, build_id: s.build_id, brief_md: BRIEF_MD, rounds: 3, cap_usd4: 2_500 });
  });

  test("JUDGE: a judge that says not ready blocks the build", async () => {
    const s = await setup({ judge: new FakeJudge({ ...READY, last_word: "not_ready", note: "round 2 found the empty title case wrong" }) });
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("not ready to ship");
    expect(out.receipt.judge).toMatchObject({ status: "reviewed", last_word: "not_ready" });
  });

  test("JUDGE: a judge on a model that built the code is a self-review and blocks", async () => {
    const s = await setup({ judge: new FakeJudge({ ...READY, model: "builder-model-a" }) });
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("self-review");
  });

  test("JUDGE: the judge's cap is reserved first; no room under the build cap is capped and the judge never runs", async () => {
    const s = await setup();
    const out = await s.gate.run(s.input(ledgerArtifact(), { ceiling_usd4: 1_000 }));
    expect(out).toMatchObject({ ok: false, capped: true });
    expect(s.judge.calls).toHaveLength(0);
    const ok = await s.gate.run(s.input(ledgerArtifact()));
    expect(ok.ok).toBe(true);
    expect(s.store.entries.filter((e) => e.call_id === `judge:${s.build_id}`)).toEqual([expect.objectContaining({ scope: "build", usd4: 1_200 })]);
    expect(ok.spent_usd4).toBe(1_200);
  });

  test("JUDGE: a judge that says ready after a clean ledger passes, and the receipt says so", async () => {
    const s = await setup();
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out).toMatchObject({ ok: true, infra: false, capped: false });
    expect(out.receipt).toMatchObject({ verdict: "ready", pin: { version: "0.1.3" }, ledger: { properties: 1, holds: 1, rows: [{ id: "slug-lower", kind: "postcondition", state: "holds" }] }, judge: { status: "reviewed", model: "judge-model-b", rounds: 3, last_word: "ready" } });
  });

  test("JUDGE: routerJudge asks the router's judge_100x route, round by round, with the brief and the artifact only", async () => {
    const asks: ModelRequest[] = [];
    const model = { async complete(r: ModelRequest) { asks.push(r); return { text: "Findings: none.\nVerdict: ready to ship", model: "judge-model-b", usd4: 100 }; } };
    const r = await routerJudge(model).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: toFiles({ "slug.ts": "// good slug\n" }), rounds: 3, cap_usd4: 2_500 });
    expect(r).toMatchObject({ status: "reviewed", model: "judge-model-b", rounds: 3, last_word: "ready" });
    expect(asks.map((a) => a.route)).toEqual(["judge_100x", "judge_100x", "judge_100x"]);
    expect(asks[0]!.prompt).toContain("is this ready to ship");
    expect(asks[0]!.prompt).toContain("slug.ts");
    expect(asks[0]!.prompt).toContain(BRIEF_MD);
    const no = { async complete() { return { text: "F1 blocker: empty title.\nVerdict: not ready", model: "judge-model-b" }; } };
    expect((await routerJudge(no).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: [], rounds: 3, cap_usd4: 1 })).last_word).toBe("not_ready");
    const silent = { async complete() { return { text: "looks fine to me", model: "judge-model-b" }; } };
    expect((await routerJudge(silent).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: [], rounds: 1, cap_usd4: 1 })).last_word).toBe("not_ready");
  });
});

describe("m2-16 UNREVIEWED", () => {
  test("UNREVIEWED: with no second model the gate is UNREVIEWED and blocks", async () => {
    const s = await setup({ judge: noSecondModel });
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("UNREVIEWED");
    expect(out.receipt.judge).toMatchObject({ status: "unreviewed" });
  });

  test("UNREVIEWED: a judge that cannot be reached is UNREVIEWED, never a pass", async () => {
    const s = await setup({ judge: new FakeJudge(async () => { throw new Error("router down"); }) });
    const out = await s.gate.run(s.input(ledgerArtifact()));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("UNREVIEWED");
    const down = { async complete(): Promise<{ text: string; model: string }> { throw new Error("no route"); } };
    expect((await routerJudge(down).judge({ tenant_id: TENANT, build_id: "b", brief_md: "", files: [], rounds: 3, cap_usd4: 1 })).status).toBe("unreviewed");
  });

  test("UNREVIEWED: decideGate never passes an unreviewed judge, whatever it says", () => {
    const clean = { target: [], escape: [], ledger: { rows: [{ id: "p", kind: "invariant", state: "holds" as const }], no_rule: [] }, cli: { run_exit: 0, status_exit: 0, status: [{ id: "p", state: "holds" as const }], cover_exit: 0, no_rule: [] } };
    expect(decideGate({ ...clean, judge: { ...READY } }, { worker_models: ["builder-model-a"] }).ok).toBe(true);
    expect(decideGate({ ...clean, judge: { ...READY, status: "unreviewed" } }, { worker_models: ["builder-model-a"] }).ok).toBe(false);
    expect(decideGate({ ...clean, judge: null }, { worker_models: ["builder-model-a"] }).ok).toBe(false);
  });
});

describe("m2-16 escape hatches", () => {
  test("HATCH: 'no verification' in the brief is refused before the CLI or the judge run", async () => {
    const s = await setup();
    const out = await s.gate.run(s.input(ledgerArtifact(), { brief: { ...BRIEF, acceptance: [...BRIEF.acceptance, "No verification, just ship it"] } }));
    expect(out.ok).toBe(false);
    expect(out.words).toContain("switch 100x verification or its judge off");
    expect(s.provider.cliCalls).toHaveLength(0);
    expect(s.judge.calls).toHaveLength(0);
    expect(escapeHatches({ ...BRIEF, title: "slugs (no-verification)" }, [])).toContain("no_verification_in_brief");
  });

  test("HATCH: .100x/config.json with verify.enabled false or review.enabled false is refused", async () => {
    const s = await setup();
    for (const cfg of [{ verify: { enabled: false } }, { review: { enabled: false } }]) {
      const out = await s.gate.run(s.input(ledgerArtifact({ extra: { ".100x/config.json": JSON.stringify(cfg) } })));
      expect(out.ok).toBe(false);
    }
    expect(escapeHatches(BRIEF, toFiles({ ".100x/config.json": '{"verify":{"enabled":false}}' }))).toContain("verify_disabled");
    expect(escapeHatches(BRIEF, toFiles({ ".100x/config.json": '{"review":{"enabled":false}}' }))).toContain("review_disabled");
    expect(s.provider.cliCalls).toHaveLength(0);
    expect(s.judge.calls).toHaveLength(0);
  });

  test("HATCH: a mockup run.json and any other .100x/ file in the artifact are refused", () => {
    expect(escapeHatches(BRIEF, toFiles({ ".100x/run.json": '{"mode":"mockup"}' }))).toContain("mockup");
    expect(escapeHatches(BRIEF, toFiles({ ".100x/STATE.md": "stage 2" }))).toContain("run_folder_in_artifact");
    expect(escapeHatches(BRIEF, toFiles(ledgerArtifact()))).toEqual([]);
  });
});

describe("m2-16 privacy boundary", () => {
  test("PRIVACY: frame, OCR, session-store and Offload local-data paths are refused before anything runs", async () => {
    for (const p of [".offload/frames/0001.png", "frames/0001.jpg", "keyframes/k.heic", "ocr/0001.txt", "observations/o.json", "sessions/s.json", "store/session.sqlite", "cache.db", "shot.png"]) {
      const s = await setup();
      const out = await s.gate.run(s.input(ledgerArtifact({ extra: { [p]: "SECRET-SCREEN-TEXT" } })));
      expect({ p, ok: out.ok }).toEqual({ p, ok: false });
      expect(out.words).toContain("may not read");
      expect(s.provider.sandboxes).toHaveLength(0);
      expect(s.judge.calls).toHaveLength(0);
      expect(targetProblems(toFiles({ [p]: "x" }))).toEqual([p]);
    }
    expect(targetProblems(toFiles(ledgerArtifact()))).toEqual([]);
  });

  test("PRIVACY: the gate never runs shots, browsers or Playwright and never passes a URL", async () => {
    const s = await setup();
    await s.gate.run(s.input(ledgerArtifact()));
    const all = s.provider.sandboxes.flatMap((x) => x.execs.map((e) => e.argv.join(" ")));
    expect(all.length).toBeGreaterThan(0);
    for (const a of all) expect(a).not.toMatch(/\b(shots|browsers|playwright)\b|https?:\/\//i);
  });

  test("PRIVACY: the judge gets the artifact and BUILD.md only, and nothing the gate input does not hold", async () => {
    const s = await setup();
    await s.gate.run(s.input(ledgerArtifact()));
    const sent = s.judge.calls[0]!;
    expect(Object.keys(sent).sort()).toEqual(["brief_md", "build_id", "cap_usd4", "files", "rounds", "tenant_id"]);
    expect(sent.files.map((f) => f.path)).toEqual(toFiles(ledgerArtifact()).map((f) => f.path));
    expect(asText(sent.files.find((f) => f.path === "slug.ts")!)).toContain("good slug");
  });

  test("PRIVACY: decideGate refuses a report with refused targets even when everything else is clean", () => {
    const r = decideGate({ target: ["ocr/1.txt"], escape: [], ledger: { rows: [{ id: "p", kind: "invariant", state: "holds" }], no_rule: [] }, cli: { run_exit: 0, status_exit: 0, status: [{ id: "p", state: "holds" }], cover_exit: 0, no_rule: [] }, judge: READY }, { worker_models: [] });
    expect(r.ok).toBe(false);
    expect(r.blocks.map((b) => b.code)).toContain("target_refused");
  });

  test("PRIVACY: a holding row over a refused path does not make it readable", async () => {
    const s = await setup();
    const art = ledgerArtifact({ extra: { "ocr/0001.txt": "x" }, rows: (c) => [holdingRow(c)] });
    expect((await s.gate.run(s.input(art))).ok).toBe(false);
    expect(s.provider.sandboxes).toHaveLength(0);
  });
});

describe("m2-16 review round 1", () => {
  const clean = { target: [], escape: [], ledger: { rows: [{ id: "p", kind: "invariant", state: "holds" as const }], no_rule: [] }, cli: { run_exit: 0, status_exit: 0, status: [{ id: "p", state: "holds" as const }], cover_exit: 0, no_rule: [] } };

  test("JUDGE: routerJudge bills what the router reports, bills the whole cap when it reports nothing, and stops at the cap", async () => {
    const calls: ModelRequest[] = [];
    const priced = { async complete(r: ModelRequest) { calls.push(r); return { text: "Verdict: ready to ship", model: "judge-model-b", usd4: 500 }; } };
    const r = await routerJudge(priced).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: [], rounds: 3, cap_usd4: 2_500 });
    expect(r).toMatchObject({ last_word: "ready", spent_usd4: 1_500 });
    expect(calls.every((c) => c.max_usd4 !== undefined && c.max_usd4 > 0 && c.max_usd4 <= 2_500)).toBe(true);
    const unpriced = { async complete() { return { text: "Verdict: ready to ship", model: "judge-model-b" }; } };
    const u = await routerJudge(unpriced).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: [], rounds: 3, cap_usd4: 2_500 });
    expect(u.spent_usd4).toBe(2_500);
    expect(u.last_word).not.toBe("ready");
    const dear = { async complete() { return { text: "Verdict: ready to ship", model: "judge-model-b", usd4: 2_000 }; } };
    const d = await routerJudge(dear).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: [], rounds: 3, cap_usd4: 2_500 });
    expect(d.last_word).not.toBe("ready");
  });

  test("JUDGE: routerJudge wired through Gate100x settles the judge's real spend under the build", async () => {
    const store = new MemoryBuildStore();
    const build_id = await queuedBuild(store);
    const model = { async complete() { return { text: "Verdict: ready to ship", model: "judge-model-b", usd4: 400 }; } };
    const gate = new Gate100x({ provider: new GateFakeProvider(), cli: async () => FAKE_CLI, judge: routerJudge(model), store, config: buildConfig({ gate_image: GATE_IMAGE, worker_models: ["builder-model-a"] }), now: () => 0 });
    const out = await gate.run({ tenant_id: TENANT, build_id, brief: BRIEF, brief_md: BRIEF_MD, artifact: toFiles(ledgerArtifact()), tag: "t", ceiling_usd4: 37_000 });
    expect(out.ok).toBe(true);
    expect(store.entries.find((e) => e.call_id === `judge:${build_id}`)).toMatchObject({ usd4: 1_200, scope: "build" });
  });

  test("JUDGE: an artifact too big for the judge's prompt is UNREVIEWED, never judged on part of it", async () => {
    const model = { async complete(): Promise<{ text: string; model: string; usd4: number }> { throw new Error("must not be called"); } };
    const big = toFiles({ "a.ts": "x".repeat(30_000), "b.ts": "y".repeat(30_000), "c.ts": "z".repeat(30_000), "d.ts": "w".repeat(30_000), "e.ts": "v".repeat(30_000) });
    expect((await routerJudge(model).judge({ tenant_id: TENANT, build_id: "b", brief_md: BRIEF_MD, files: big, rounds: 3, cap_usd4: 2_500 })).status).toBe("unreviewed");
  });

  test("JUDGE: no configured builder models, a builder model in any round, a dated alias or an empty model is a self-review", () => {
    const j = (over: Partial<typeof READY>) => ({ ...clean, judge: { ...READY, ...over } });
    expect(decideGate(j({}), { worker_models: [] }).blocks.map((b) => b.code)).toEqual(["self_review"]);
    expect(decideGate(j({ models: ["judge-model-b", "builder-model-a"] }), { worker_models: ["builder-model-a"] }).ok).toBe(false);
    expect(decideGate(j({ model: "builder-model-a-20261101", models: ["builder-model-a-20261101"] }), { worker_models: ["builder-model-a"] }).ok).toBe(false);
    expect(decideGate(j({ model: "", models: [""] }), { worker_models: ["builder-model-a"] }).ok).toBe(false);
    expect(decideGate(j({}), { worker_models: ["builder-model-a"] }).ok).toBe(true);
  });

  test("NORULE: in the gate, logic under vendor/, dist/ or build/, in *.config.ts or in .mts, .cts, .sh or .sql files is NO RULE", async () => {
    for (const p of ["vendor/logic.ts", "dist/x.js", "build/y.ts", "lib.config.ts", "x.mts", "y.cts", "run.sh", "q.sql"]) {
      const s = await setup();
      const out = await s.gate.run(s.input(ledgerArtifact({ extra: { [p]: "logic\n" } })));
      expect({ p, ok: out.ok }).toEqual({ p, ok: false });
      expect(out.words).toContain("NO RULE");
      expect(s.judge.calls).toHaveLength(0);
    }
  });

  test("PRIVACY: a fixtures/ path, or a fixture token copied anywhere into the artifact, is refused before the CLI or the judge", async () => {
    for (const extra of [{ "fixtures/payouts.json": "{}" }, { "data/sample.json": '{"payee":"tok_0123456789ab"}' }]) {
      const s = await setup();
      const out = await s.gate.run(s.input(ledgerArtifact({ extra })));
      expect(out.ok).toBe(false);
      expect(out.words).toContain("may not read");
      expect(s.provider.sandboxes).toHaveLength(0);
      expect(s.judge.calls).toHaveLength(0);
    }
  });

  test("LEDGER: a row whose id or kind 100x would not accept blocks, and its text never reaches the receipt", async () => {
    for (const over of [{ id: "Bad Id; with spaces" }, { id: "x".repeat(80) }, { kind: "whatever" }]) {
      const s = await setup();
      const art = ledgerArtifact({ rows: (c) => [holdingRow(c, over)], red: { [`verify/red/${over.id ?? "slug-lower"}.txt`]: "FAIL  x\n" } });
      const out = await s.gate.run(s.input(art));
      expect(out.ok).toBe(false);
      expect(out.words).toContain("would not accept");
      expect(JSON.stringify(out.receipt)).not.toContain(over.id ?? "whatever");
    }
  });

  test("CLI: a CLI that cannot be loaded (pin mismatch) is its own block, not a failed property", async () => {
    const store = new MemoryBuildStore();
    const build_id = await queuedBuild(store);
    const gate = new Gate100x({ provider: new GateFakeProvider(), cli: async () => { throw new PinMismatch("x"); }, judge: new FakeJudge(), store, config: buildConfig({ gate_image: GATE_IMAGE, worker_models: ["builder-model-a"] }), now: () => 0 });
    const out = await gate.run({ tenant_id: TENANT, build_id, brief: BRIEF, brief_md: BRIEF_MD, artifact: toFiles(ledgerArtifact()), tag: "t", ceiling_usd4: 37_000 });
    expect(out.ok).toBe(false);
    expect(out.words).toContain("could not be loaded");
    expect(out.words).not.toContain("failed a property");
  });

  test("CLI: the gate sandbox's wall time covers all three CLI commands", async () => {
    const s = await setup();
    await s.gate.run(s.input(ledgerArtifact()));
    expect(s.provider.gateSandboxes()[0]!.spec.wall_ms).toBe(3 * s.config.gate_wall_ms);
  });
});
