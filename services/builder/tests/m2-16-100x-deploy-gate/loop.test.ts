// ORDER, READY, DEPLOY, and the loop halves of UNREVIEWED and PRIVACY: the gate wired into runBuild and the deploy
// approval, with the p45a build loop around it.
import { describe, expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "../../src/hash.ts";
import { buildRoutes, InlineBuildRunner } from "../../src/http.ts";
import { gatePassed, noSecondModel, type DeployGate, type GateInput } from "../../src/gate100x/gate.ts";
import { file, frozenFix, MEMBER, TENANT } from "../p45a-build-loop/setup.ts";
import { asText, FakeJudge, gateHarness, holdingRow as gateRow, ledgerArtifact, READY, type GateHarness } from "./fixtures.ts";

async function finalOf(h: GateHarness, build_id: string) {
  return (await h.store.get(TENANT, build_id))!;
}

/** A gate that records its inputs and passes them to the real one. */
function spyGate(h: GateHarness): { calls: GateInput[] } {
  const calls: GateInput[] = [];
  const real = h.deps.gate;
  const spy: DeployGate = { async run(i) { calls.push(structuredClone(i)); return real.run(i); } };
  h.deps.gate = spy;
  return { calls };
}

function http(h: GateHarness) {
  const deployed: unknown[] = [];
  const runner = new InlineBuildRunner(h.deps);
  const route = buildRoutes({ ...h.deps, runner, routines: { async deploy(i) { deployed.push(i); return { routine_id: "rt_1", version: 1 }; } } });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await route(new Request(`http://offload.test${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }), { tenant_id: TENANT, member_id: MEMBER });
    return { status: res!.status, body: (await res!.json()) as Record<string, any> };
  };
  return { call, deployed, runner };
}

describe("m2-16 order", () => {
  test("ORDER: the gate runs once, after both fresh-sandbox shards passed, with the winner's artifact", async () => {
    const h = gateHarness();
    const spy = spyGate(h);
    const { build_id } = await h.okAndRun();
    expect((await finalOf(h, build_id)).state).toBe("ready");
    expect(spy.calls).toHaveLength(1);
    const attempts = await h.store.attempts(TENANT, build_id);
    expect(attempts[0]).toMatchObject({ frozen_pass: true, held_out_pass: true, outcome: "pass" });
    expect(spy.calls[0]!.artifact.map((f) => f.path)).toEqual(attempts[0]!.artifact_files);
    // The frozen accept.test.ts shards ran (and finished) before the gate's sandbox was made.
    const order = h.provider.sandboxes.map((s) => (s.spec.image === h.deps.config.gate_image ? "gate" : s.spec.role));
    expect(order.at(-1)).toBe("gate");
    expect(order.filter((x) => x === "verification").length).toBeGreaterThanOrEqual(4);
  });

  test("ORDER: no gate when a shard fails and no worker passes", async () => {
    const h = gateHarness([{ files: { ...ledgerArtifact(), "slug.ts": "// bad slug\n" } }]);
    const spy = spyGate(h);
    const { build_id } = await h.okAndRun();
    expect((await finalOf(h, build_id)).state).toBe("failed");
    expect(spy.calls).toHaveLength(0);
    expect(h.judge.calls).toHaveLength(0);
  });

  test("ORDER: no gate when the teeth gate stops the build or a check is tampered with", async () => {
    const toothless = gateHarness([{}]);
    toothless.provider.verdict = () => ({ pass: true });
    const s1 = spyGate(toothless);
    expect((await finalOf(toothless, (await toothless.okAndRun()).build_id)).state).toBe("failed");
    expect(s1.calls).toHaveLength(0);
    const tampered = gateHarness([{ files: ledgerArtifact(), tamper: true }]);
    const s2 = spyGate(tampered);
    expect((await finalOf(tampered, (await tampered.okAndRun()).build_id)).state).toBe("tampered");
    expect(s2.calls).toHaveLength(0);
  });

  test("ORDER: a fan-out winner is gated with its own artifact, not worker 1's", async () => {
    const h = gateHarness([{ files: { ...ledgerArtifact(), "slug.ts": "// bad slug\n" } }, { files: ledgerArtifact() }]);
    const spy = spyGate(h);
    const { build_id } = await h.okAndRun();
    const b = await finalOf(h, build_id);
    expect(b.state).toBe("ready");
    expect(spy.calls).toHaveLength(1);
    expect(asText(spy.calls[0]!.artifact.find((f) => f.path === "slug.ts")!)).toContain("good slug");
  });
});

describe("m2-16 ready", () => {
  test("READY: a passing gate puts gate_100x in the receipt and receipt_hash covers it", async () => {
    const h = gateHarness();
    const { build_id } = await h.okAndRun();
    const b = await finalOf(h, build_id);
    expect(b.state).toBe("ready");
    const receipt = b.receipt as Record<string, any>;
    expect(receipt["gate_100x"]).toMatchObject({ verdict: "ready", ledger: { properties: 1, holds: 1 }, judge: { status: "reviewed", last_word: "ready", model: "judge-model-b" } });
    expect(b.receipt_hash).toBe(sha256Hex(canonicalJson(receipt)));
    expect(gatePassed(receipt)).toBe(true);
    // the judge's spend is in the build's spend and the receipt
    expect(b.spent_usd4).toBeGreaterThanOrEqual(1_200);
  });

  test("READY: a refused gate leaves the build not ready, with fixed plain words and no paths or ids", async () => {
    const h = gateHarness([{ files: ledgerArtifact({ red: null }) }]);
    const { build_id } = await h.okAndRun();
    const b = await finalOf(h, build_id);
    expect(b.state).toBe("failed");
    expect(b.receipt_hash).toBeNull();
    const note = b.stages.at(-1)!.note!;
    expect(note).toStartWith("Needs you: the 100x gate refused this build.");
    expect(note).toContain("never failed on a planted bug");
    expect(note).not.toMatch(/verify\/|slug-lower|\.ts\b|\/work|\/check/);
    expect(b.stages.map((s) => s.name)).toEqual(["teeth_gate", "worker", "verification", "winner"]);
  });

  test("READY: a stale property blocks ready", async () => {
    const art = ledgerArtifact();
    const h = gateHarness([{ files: { ...art, "slug.ts": art["slug.ts"] + "// good, edited after the sync\n" } }]);
    const b = await finalOf(h, (await h.okAndRun()).build_id);
    expect(b.state).toBe("failed");
    expect(b.stages.at(-1)!.note).toContain("stale");
  });

  test("READY: a broken property blocks ready", async () => {
    const h = gateHarness([{ files: ledgerArtifact({ rows: (c) => [{ ...gateRow(c), status: "broken" }] }) }]);
    const b = await finalOf(h, (await h.okAndRun()).build_id);
    expect(b.state).toBe("failed");
    expect(b.stages.at(-1)!.note).toContain("broken");
  });

  test("READY: no room for the judge under the cap ends the build capped; a gate outage ends it infra_failed", async () => {
    const capped = gateHarness([{ files: ledgerArtifact(), spent_usd: 0.68 }], { config: { judge_cap_usd4: 31_000 } });
    expect((await finalOf(capped, (await capped.okAndRun()).build_id)).state).toBe("capped");
    const down = gateHarness();
    down.provider.gateOutage = true;
    expect((await finalOf(down, (await down.okAndRun()).build_id)).state).toBe("infra_failed");
  });
});

describe("m2-16 UNREVIEWED in the loop", () => {
  test("UNREVIEWED: with no second model the build is not ready and the note says UNREVIEWED", async () => {
    const h = gateHarness(undefined, { judge: noSecondModel });
    const b = await finalOf(h, (await h.okAndRun()).build_id);
    expect(b.state).toBe("failed");
    expect(b.stages.at(-1)!.note).toContain("UNREVIEWED");
  });
});

describe("m2-16 deploy", () => {
  const good = (b: { artifact_sha256: string | null; receipt_hash: string | null; definition_hash: string | null }) => ({ artifact_sha256: b.artifact_sha256, receipt_hash: b.receipt_hash, definition_hash: b.definition_hash });

  test("DEPLOY: a build that passed the gate deploys with the three exact hashes, and a wrong hash is still 403", async () => {
    const h = gateHarness();
    const a = http(h);
    const { build_id } = await h.okAndRun();
    const b = await finalOf(h, build_id);
    expect((await a.call("POST", `/v1/builds/${build_id}/deploy`, { ...good(b), receipt_hash: "f".repeat(64) })).status).toBe(403);
    const ok = await a.call("POST", `/v1/builds/${build_id}/deploy`, good(b));
    expect(ok.status).toBe(201);
    expect(a.deployed).toHaveLength(1);
  });

  async function readyWithReceipt(receipt: unknown) {
    const h = gateHarness();
    const a = http(h);
    const { build_id } = await h.okAndRun();
    const row = h.store.builds.get(`${TENANT}/${build_id}`)!;
    row.receipt = receipt;
    row.receipt_hash = sha256Hex(canonicalJson(receipt));
    return { h, a, build_id, body: good(row) };
  }

  test("DEPLOY: a ready row whose receipt has no gate is refused 409 and no deploy approval is minted", async () => {
    const { h, a, build_id, body } = await readyWithReceipt({ build_id: "x", spent_usd: "0.1000" });
    const r = await a.call("POST", `/v1/builds/${build_id}/deploy`, body);
    expect(r.status).toBe(409);
    expect(r.body["error"]["code"]).toBe("state_conflict");
    expect(r.body["error"]["message"]).toContain("100x gate");
    expect([...h.approvals.rows.values()].filter((x) => x.kind === "deploy")).toHaveLength(0);
    expect(a.deployed).toHaveLength(0);
  });

  test("DEPLOY: an UNREVIEWED gate, a not-ready judge or a stale row in the receipt is refused 409", async () => {
    const h0 = gateHarness();
    const base = ((await finalOf(h0, (await h0.okAndRun()).build_id)).receipt as Record<string, any>)["gate_100x"];
    const variants = [
      { ...base, judge: { ...base.judge, status: "unreviewed" } },
      { ...base, judge: { ...base.judge, last_word: "not_ready" } },
      { ...base, ledger: { ...base.ledger, rows: [{ ...base.ledger.rows[0], state: "stale" }] } },
      { ...base, ledger: { properties: 0, holds: 0, rows: [] } },
      { ...base, verdict: "blocked" },
    ];
    for (const g of variants) {
      const { a, build_id, body } = await readyWithReceipt({ build_id: "x", gate_100x: g });
      expect((await a.call("POST", `/v1/builds/${build_id}/deploy`, body)).status).toBe(409);
      expect(a.deployed).toHaveLength(0);
    }
  });

  test("DEPLOY: a build refused by the gate cannot be deployed (409, not ready)", async () => {
    const h = gateHarness(undefined, { judge: new FakeJudge({ ...READY, last_word: "not_ready" }) });
    const a = http(h);
    const { build_id } = await h.okAndRun();
    const r = await a.call("POST", `/v1/builds/${build_id}/deploy`, { artifact_sha256: "a".repeat(64), receipt_hash: "b".repeat(64), definition_hash: "c".repeat(64) });
    expect(r.status).toBe(409);
    expect(a.deployed).toHaveLength(0);
  });
});

describe("m2-16 privacy in the loop", () => {
  test("PRIVACY: a canary in the fixtures and observer-shaped fix data never reaches the gate sandbox or the judge", async () => {
    const CANARY = "CANARY-OBSERVER-7f3a";
    const fix = frozenFix({ fixtures: [file("fixtures/payouts.json", `{"row":"tok_0123456789ab ${CANARY}"}`), file("frames/0001.png", CANARY), file("ocr/0001.txt", CANARY)] });
    const h = gateHarness(undefined, { fix });
    const { build_id } = await h.okAndRun();
    expect((await finalOf(h, build_id)).state).toBe("ready");
    const gateSb = h.provider.gateSandboxes();
    expect(gateSb).toHaveLength(1);
    for (const sb of gateSb) {
      for (const [p, bytes] of [...sb.work, ...sb.check]) {
        expect(p).not.toMatch(/^(fixtures|frames|ocr)\//);
        expect(new TextDecoder().decode(bytes)).not.toContain(CANARY);
      }
    }
    expect(JSON.stringify(h.judge.calls)).not.toContain(CANARY);
    expect(h.judge.calls[0]!.files.map((f) => f.path)).not.toContain("fixtures/payouts.json");
  });

  test("PRIVACY: a worker that copies OCR text into its artifact is refused before the gate sandbox or the judge", async () => {
    const h = gateHarness([{ files: { ...ledgerArtifact(), "ocr/copied.txt": "SECRET-SCREEN-TEXT" } }]);
    const b = await finalOf(h, (await h.okAndRun()).build_id);
    expect(b.state).toBe("failed");
    expect(h.provider.gateSandboxes()).toHaveLength(0);
    expect(h.judge.calls).toHaveLength(0);
  });
});


describe("m2-16 review round 1 (loop)", () => {
  test("READY: a gate that says ok with a receipt that does not pass gatePassed never makes the build ready", async () => {
    const h = gateHarness();
    const real = h.deps.gate;
    h.deps.gate = { async run(i) { const o = await real.run(i); return { ...o, ok: true, receipt: { ...o.receipt, judge: { ...o.receipt.judge!, status: "unreviewed" } } }; } };
    const b = await finalOf(h, (await h.okAndRun()).build_id);
    expect(b.state).toBe("failed");
    expect(b.receipt_hash).toBeNull();
  });

  test("PRIVACY: a worker that copies a fixture's tokenised row into its artifact is refused before the gate sandbox or the judge", async () => {
    const fix = frozenFix({ fixtures: [file("fixtures/payouts.json", '{"row":"tok_0123456789ab"}')] });
    const h = gateHarness([{ files: { ...ledgerArtifact(), "data/sample.json": '{"row":"tok_0123456789ab"}' } }], { fix });
    const b = await finalOf(h, (await h.okAndRun()).build_id);
    expect(b.state).toBe("failed");
    expect(h.provider.gateSandboxes()).toHaveLength(0);
    expect(h.judge.calls).toHaveLength(0);
  });
});
