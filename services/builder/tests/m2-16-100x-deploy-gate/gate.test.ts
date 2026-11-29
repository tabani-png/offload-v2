// CLI, JUDGE, UNREVIEWED, HATCH, PRIVACY: the Gate100x itself, on a fake sandbox provider and a scripted judge.
import { describe, expect, test } from "bun:test";
import { buildConfig } from "../../src/config.ts";
import { decideGate, escapeHatches, Gate100x, noSecondModel, routerJudge, targetProblems, type GateInput } from "../../src/gate100x/gate.ts";
import { GATE_CLI_ARGV, GATE_CLI_DIR } from "../../src/gate100x/pin.ts";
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
      [...GATE_CLI_ARGV, "verify", "cover", "--root", "/work", "slug.ts"],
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
    const model = { async complete(r: ModelRequest) { asks.push(r); return { text: "Findings: none.\nVerdict: ready to ship", model: "judge-model-b" }; } };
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
    expect(decideGate({ ...clean, judge: { ...READY } }, { worker_models: [] }).ok).toBe(true);
    expect(decideGate({ ...clean, judge: { ...READY, status: "unreviewed" } }, { worker_models: [] }).ok).toBe(false);
    expect(decideGate({ ...clean, judge: null }, { worker_models: [] }).ok).toBe(false);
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
