---
id: m2-16-100x-deploy-gate
title: 100x gate on the OK, build path - after the frozen and held-out checks pass, the 100x ledger must be clean and a second-model judge must say ready before a build is ready to ship or can get its deploy approval
milestone: M2
status: done
depends_on: [p45a-build-loop]
parallel_safe: false
human_gated: false
model_tier: opus
size: M
parallel_group: M2-C
owns: [services/builder/**, verify/**, skills/**]
verify: bash slices/m2-16-100x-deploy-gate/verify.sh
min_tests: 60
paths_in_scope: [services/builder/**, verify/**, skills/**, .gitignore, NOTICE, docs/API.md, docs/DATA_MODEL.md, docs/GLOSSARY.md, docs/ARCHITECTURE.md, docs/ROADMAP.md, docs/SECURITY_PRIVACY.md, docs/adr/0040-100x-gate-on-the-ok-build-path.md, docs/adr/README.md, slices/m2-16-100x-deploy-gate/**]
paths_out_of_scope: [ee/**, apps/**, packages/**, services/api/**, services/runtime/**, services/broker/**, services/brain/**, .github/**, .claude/**, package.json, bun.lock]
red_tests: [ORDER, LEDGER, NORULE, CLI, JUDGE, UNREVIEWED, HATCH, PRIVACY, READY, DEPLOY, PIN, REPO]
---

# m2-16-100x-deploy-gate

## Summary
The owner approved [DeadInternetStudios/100x-engineer-skill](https://github.com/DeadInternetStudios/100x-engineer-skill)
v0.1.3 (MIT, Node 22+) as the deploy gate on the OK, build path. This slice adds the **100x gate** to
`services/builder`: it runs after the winner's frozen check set and held-out check passed in fresh verification
sandboxes (the existing frozen `accept.test.ts` shards, [ARCHITECTURE section 8](../../docs/ARCHITECTURE.md#8-build-orchestrator)),
never instead of them, and before the build becomes ready to ship. It needs a clean **100x ledger** in the artifact
(`verify/ledger.tsv`: every property holds, none stale, broken, unchecked or never failed on a planted bug, and no code
file with NO RULE), then a second-model **100x judge** that says ready. UNREVIEWED is not passing. The deploy approval
(`POST /v1/builds/{id}/deploy`, [ADR 0032](../../docs/adr/0032-deploy-approval-binds-definition.md)) keeps binding
`artifact_sha256`, `receipt_hash` and `definition_hash`, and also refuses a build whose receipt does not carry a passing
gate. Decision record: [ADR 0040](../../docs/adr/0040-100x-gate-on-the-ok-build-path.md) (proposed).

Kept as they are: the one-time OK, build approval, the frozen check set, the held-out check, the teeth gate, the
test-first worker, the nonce proof, the fresh-sandbox verdict and the deploy approval's three hashes. The p45a tests
(GATE, CHECKS, HELDOUT, TEETH, READY, DEPLOY and the rest) are not changed except `setup.ts`, which gets a gate that
passes so those tests keep testing the loop in isolation.

The repo also gets its own 100x ledger at `verify/ledger.tsv` (with `verify/history.tsv` and `verify/red/`), with
properties of the gate code itself, each shown failing once on a planted bug and recorded with the pinned CLI. `.100x/`
(100x run folders) is gitignored; the ledger is tracked so it travels with the branch.

## Contract
- No new package dependency. The 100x CLI is **not vendored**: it is pinned in code (`services/builder/src/gate100x/pin.ts`)
  as version `0.1.3`, tag `v0.1.3` at commit `fb4449ae02c9e2e1c8c9deb20178f419be8b60f2`, release file
  `100x-engineer-skill-0.1.3.tgz` with SHA-256 `98b7b86d80bd96eaa485f86c4d817f947ed997a60092e1a1b1985aaeab3a8c52`.
  `pinnedCliFiles(tgz)` refuses any other bytes before it unpacks them. `verify/fetch-100x.sh` downloads that file,
  checks the SHA-256, unpacks it into a cache folder outside the repo and prints the CLI's path. No floating `main`.
- New runtime component: the 100x CLI runs as a Node 22+ process **inside a fresh verification sandbox** (network
  denied, no credentials, artifact in `/work`, the pinned CLI read-only in `/check/100x`), beside the Bun builder. It
  never runs on the host and never gets a host path ([ADR 0040](../../docs/adr/0040-100x-gate-on-the-ok-build-path.md)).
- MIT code ported (in `NOTICE`): the ledger columns and the `hashCovers`, `redProof`, `rowState` and `covering` rules of
  100x `lib/verify.mjs`, rewritten in TypeScript over the artifact's files so Offload computes the ledger state itself
  (numbers and decisions come from code) and checks it against the CLI's own answer.
- `services/builder/src/gate100x/`:
  - `ledger.ts`: `parseLedger(text)`, `hashCovers(files, covers)` (16 hex, byte-for-byte the 100x 0.1.3 hash),
    `rowState(files, row)` → `holds | stale | broken | unproven | unchecked | waived`, `noRule(files, rows)` (code files
    with no covering property; a waiver does not excuse a code file in the gate), `readLedger(files)`.
  - `gate.ts`: `Gate100x` (the real `DeployGate`), `decideGate(report)` (pure), `escapeHatches(brief, files)`,
    `targetProblems(files)`, `gatePassed(receipt)`, `JudgePort`, `JudgeResult`, `noSecondModel` (the default judge:
    always UNREVIEWED), `routerJudge(model)` (asks the model router's `judge_100x` route, never a model id).
  - `pin.ts`: `HUNDREDX_PIN`, `GATE_CLI_DIR = "/check/100x"`, `pinnedCliFiles(tgz, pin?)`.
- `BuildDeps` gains `gate: DeployGate` with `run(GateInput) → GateOutcome`:
  - `GateInput { tenant_id, build_id, brief, brief_md, artifact: SandboxFile[], tag, ceiling_usd4 }`. Nothing else
    reaches the gate: no fixtures, no observations, no host paths.
  - `GateOutcome { ok, infra, capped, words, receipt: Gate100xReceipt, spent_usd4 }`.
- `BuildConfig` gains `gate_image` (default: the verification image; it must carry Node 22+), `gate_wall_ms`
  (5 min), `judge_rounds` (3), `judge_cap_usd4` (2_500 = $0.25), `worker_models` (`[]`: model ids that built, from
  config, so a judge on one of them is a self-review).
- `ModelRoute` gains `judge_100x`; `ModelRequest` gains an optional `max_usd4` and the reply an optional `usd4` (the
  call's settled cost). `routerJudge` bills what the router reports and treats a missing cost as the rest of its cap.
- `JudgeResult` carries every round's model (`models`). `worker_models` empty (the default) makes every judge a
  self-review; a dated alias of a builder model is one too.
- Gate order (each step only when the one before passed): target check → escape hatches → Offload's reading of the
  ledger → the pinned CLI in a fresh sandbox (`100x verify run`, `100x verify status`, `100x verify cover <code files>`,
  all `--root /work`) → reserve `judge_cap_usd4` → judge → `decideGate`. A provider outage is `infra_failed`; no room for
  the judge's reservation is `capped`; any other refusal ends the build `failed` with a `Needs you:` note in fixed words.
- Ready receipt gains `gate_100x`: `{ verdict: "ready", pin: { version, commit }, ledger: { properties, holds, rows[]
  { id, kind, state } }, judge: { status, model, rounds, last_word } }`. `receipt_hash` covers it, so the deploy approval
  binds it.
- `POST /v1/builds/{id}/deploy`: 409 `state_conflict` ("this build has not passed the 100x gate") unless
  `gatePassed(receipt)`: verdict ready, at least one property, every row holds, judge `reviewed` with last word `ready`.
  Checked before any approval is minted.
- Escape hatches refused on every approved build: `no verification` in the brief, any `.100x/` file in the artifact,
  `.100x/config.json` with `verify.enabled` or `review.enabled` false, `run.json` mode `mockup`.
- Privacy boundary: the gate sandbox and the judge get only the winner's artifact and BUILD.md. Artifact paths that
  look like observer frames, OCR, session stores or Offload's local data (`.offload/`, `frames/`, `keyframes/`, `ocr/`,
  `observations/`, `sessions/`, `fixtures/`, images, `*.sqlite`, `*.db`), and any file holding a fixture token
  (`tok_` + 12 hex), are refused before anything runs. The gate never runs
  `100x shots`, `100x browsers` or any Playwright command and never passes a URL.

## Red tests (write these first, run them, see them fail)
Tests live in `services/builder/tests/m2-16-100x-deploy-gate/`.

| Tag | Asserts |
|---|---|
| ORDER | the gate runs once, after the winner's frozen and held-out shards passed, with the winner's artifact; it never runs on a teeth failure, a failed worker, a tampered build or no winner |
| LEDGER | parse and hash match 100x 0.1.3 on a fixture; stale (covered code changed), broken, unchecked and never-failed (no red file, or no FAIL line) each block ready; an empty ledger blocks; the repo's own `verify/ledger.tsv` holds on the code as it is now |
| NORULE | a code file no property covers is NO RULE and blocks; a waiver does not excuse a code file; tests, `routine.json` and `verify/` need no rule |
| CLI | the pinned CLI runs in a fresh verification sandbox with exact argv, cwd `/work`, no network, no env beyond the allowlist; `verify run`, `status`, `cover`; a CLI answer that disagrees with Offload's reading blocks; a nonzero exit blocks; a provider outage is `infra_failed` |
| JUDGE | the judge runs only after the ledger is clean; `not_ready` blocks; a judge on a builder model (self-review) blocks; its cap is reserved first and no room is `capped`; ready passes; `routerJudge` asks route `judge_100x` |
| UNREVIEWED | no second model (`noSecondModel`) is UNREVIEWED and blocks ready and deploy; the stage note says UNREVIEWED |
| HATCH | `no verification` in the brief, `.100x/config.json` with `verify.enabled` false or `review.enabled` false, `run.json` mode mockup and any `.100x/` file are refused before the CLI or the judge run |
| PRIVACY | a canary in the fixtures and the observer-shaped data never reaches the gate sandbox or the judge; frame, OCR, session-store and `.offload/` paths are refused before anything runs; no `shots`, `browsers` or URL in any argv |
| READY | a passing gate puts `gate_100x` in the receipt and `receipt_hash` covers it; a refused gate leaves the build not ready with fixed plain words and no paths |
| DEPLOY | deploy is 409 for a ready row without a passing gate, with an UNREVIEWED gate, or a stale row; a passing gate still needs the three exact hashes (403) |
| PIN | the pin is exact (version, tag commit, release SHA-256, no branch); `pinnedCliFiles` refuses other bytes and unpacks a matching tarball into `/check/100x` paths |
| REPO | `.100x/` is gitignored; `verify/ledger.tsv`, `verify/history.tsv` and every red file it names are tracked |

## Out of scope
Building the router-backed judge's model config (routes live in the model router, m5-03), the worker loading the
`offload-100x` skill (m2-07 builds the Agent SDK worker), a repair turn after a `not_ready` judge (m2-07), the gate
image with Node 22 (spike S4), the full `100x finish` prototype checks (hero screenshot, screen matrix, asks, polish
passes: a routine has no screen), and every paused server-chain slice. No change to `ee/**`, `apps/mac/**` or the Build
response shape.

## Verify
`bash slices/m2-16-100x-deploy-gate/verify.sh`: typecheck; the slice suite has at least `min_tests` tests and every tag
is present and passing; the full suite passes (needs Postgres 17 at `DATABASE_URL` for p45a's store tests); every change
since `BASE` matches `paths_in_scope` and none matches `paths_out_of_scope`.

## Scope changes
- Review round 1 (independent Opus review, no blockers): fixed the judge's billing and cap (router-reported cost,
  `max_usd4`, missing cost billed the whole rest of the cap, a 128 KB prompt limit), self-review (empty `worker_models`,
  any round, dated aliases, empty model ids), NO RULE by file name (the gate's stricter `gateCodeFiles`), fixture rows a
  worker copied into its artifact (`fixtures/` and fixture tokens refused), ledger ids and kinds 100x would not accept
  (`ledger_invalid`), a CLI that cannot load (`cli_unavailable`), `--` before the cover paths, the gate sandbox's wall
  time (3 x `gate_wall_ms`), and `ready` now also needs `gatePassed` on the gate's receipt. Red tests first
  (`b66912b`). Three earlier tests changed with the SPEC: the exact cover argv gains `--`, the `UNREVIEWED: decideGate`
  test names a builder model (an empty list now blocks), and the `routerJudge` test's fake router reports a cost. Not
  taken: a stage of its own for the gate (it would change p45a's stage lists and the Mac's stage rows); the self-attested
  planted-bug proof is recorded in ADR 0040's Consequences.
- Review round 2 (same reviewer, `e4d2c0a..b16b15d`): no blockers, no majors. Its notes: the fixture-token check is a
  heuristic (untokenised values copied by a worker are caught only by the router's masking), and `node_modules/` or
  `tests/fixtures/` in an artifact now blocks; `skills/offload-100x/SKILL.md` tells workers so.
- `services/builder/tests/p45a-build-loop/setup.ts` (p45a's shared fixture, inside `services/builder/**`) gets one dep,
  `gate: passingGate`, a stand-in that passes like a clean gate, because `BuildDeps.gate` is required: every build goes
  through the gate. No p45a test or assertion changed; all 145 p45a tests pass.
- After the red commit, `gate.test.ts`'s `setup()` got a type cast on its judge (`as FakeJudge`) so the file typechecks.
  No assertion changed.
- `verify/fetch-100x.sh` unpacks into a cache folder outside the repo, not `.100x/cli/` as first written: the doc-link
  linter walks every Markdown file in the worktree, the fetched CLI's own README links files outside its package, and
  `scripts/` is out of scope. `.100x/` stays gitignored for 100x run folders.
- `skills/` holds one Offload skill, `skills/offload-100x/SKILL.md`, for build workers. 100x's own skills (`100x`,
  `100x-setup`, `100x-judge`, `100x-grind`) are not vendored: they ship inside the pinned release file. The gate does not
  run them; it runs the CLI's `verify` commands and its own judge port, which follows `100x-judge` (rounds, the brutal
  question, UNREVIEWED when no second model starts) and stops at the first round that is not ready (`100x-grind` would
  fix and ask again; the repair turn is m2-07).
- The repo's `verify/ledger.tsv` covers `services/builder/src/loop.ts`, `http.ts` and `gate100x/{gate,ledger,pin}.ts`.
  A later slice that edits one of them fails this slice's `LEDGER:` test until it re-runs and syncs the property
  (`verify/README.md`). That is the ledger doing its job.
