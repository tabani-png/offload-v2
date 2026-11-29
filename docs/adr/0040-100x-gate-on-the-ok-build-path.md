# 0040. The 100x gate on the OK, build path

Status: proposed (the owner approved 100x as the deploy gate on 2026-11-29; this record needs Muhammad's sign-off) ·
Date: 2026-11-29

## Context
A build is ready to ship when its winner passed the frozen check set and the held-out check in fresh verification
sandboxes ([ADR 0029](0029-build-verdicts.md)). Those checks say the tool does what the brief's acceptance lines say.
They do not say that every piece of logic in the tool has a stated property that can fail, or that a model which did
not build it would ship it. The owner approved [DeadInternetStudios/100x-engineer-skill](https://github.com/DeadInternetStudios/100x-engineer-skill)
v0.1.3 (MIT, Node 22+) for that: its in-repo ledger of checked properties (`verify/ledger.tsv`) and its second-model
judge. 100x was built for prototype runs, with escape hatches for the person at the keyboard (`no verification` in the
brief, `verify.enabled false`, mockups) and a `finish` step that also checks screenshots, a screen matrix and asks. An
approved Offload build is not a prototype and has no person at the keyboard.

## Decision
- **Where**: the 100x gate runs in `services/builder` after the winner is picked, so only after its frozen and held-out
  shards passed, and before `ready`. It adds to the check set, the held-out check, the teeth gate, the one-time OK, build
  approval and the deploy approval ([ADR 0032](0032-deploy-approval-binds-definition.md)); it replaces none of them.
- **What passes**: (1) the gate reads only the winner's artifact and BUILD.md; (2) no escape hatch; (3) a clean ledger:
  at least one property, every property `holds` (not stale, broken, unchecked, or never failed on a planted bug), and no
  code file with NO RULE; (4) the pinned CLI agrees in a fresh sandbox; (5) a second-model judge said ready. UNREVIEWED
  (no second model reachable) is not passing. A judge on a model that built it is a self-review and does not pass.
- **Who decides**: code. The builder reads the ledger itself (100x's ledger rules ported to TypeScript, `ledger.ts`)
  and checks the CLI's answer against it; `decideGate` is one pure function. Words on a refused build are fixed.
- **The CLI, pinned**: 100x 0.1.3, tag `v0.1.3` at commit `fb4449ae02c9e2e1c8c9deb20178f419be8b60f2`, release file
  `100x-engineer-skill-0.1.3.tgz` with SHA-256 `98b7b86d80bd96eaa485f86c4d817f947ed997a60092e1a1b1985aaeab3a8c52`.
  Bytes with another hash are refused before they are unpacked. Not vendored, no floating `main`, no npm range.
- **Where the CLI runs**: as a Node 22+ process inside a fresh verification sandbox, beside the Bun builder: network
  denied, no credentials, the artifact in `/work`, the CLI read-only in `/check/100x`. It runs `verify run` (every
  property's command, re-run there), `verify status` and `verify cover <every code file>`, all `--root /work`. It never
  runs on the host and never gets a host path. The gate image is config (`gate_image`) and must carry Node 22+.
- **The judge**: the builder asks the model router's `judge_100x` route (never a model id in code), in rounds (the code,
  the brief, the ship test; `judge_rounds`, 3), with the 100x question "is this ready to ship? Be brutal". Its cap
  (`judge_cap_usd4`, $0.25) is reserved under the build cap before it runs; no room ends the build `capped`. Each call
  carries what is left of the cap (`max_usd4`); the spend is what the router reports, a call with no reported cost is
  billed the rest of the cap and ends the judging not ready, and an artifact too big to show whole (over 128 KB, or a
  file over 32 KB) is UNREVIEWED. Every round's model must be a second model: a judge on a model in `worker_models` or a
  dated alias of one is a self-review, and an empty `worker_models` (the default) counts every judge as a self-review.
  Until the route is configured the judge is `noSecondModel`, and every build is UNREVIEWED and not ready.
- **Escape hatches are not honored** on an approved build: `no verification` in the brief, any `.100x/` file in the
  artifact, `verify.enabled` or `review.enabled` false, a mockup run. A waiver does not excuse a code file (100x only
  warns about it), and the gate's code rule is stricter than 100x's: files under `vendor/`, `dist/`, `build/` or
  `verify/`, `*.config.*` files and `.mts`, `.cts`, `.sh` and `.sql` files need a property too. A ledger row whose id,
  kind or level 100x would not accept blocks, so worker text never reaches a receipt.
- **Privacy**: 100x takes Playwright screenshots and sends work to a second model. The gate sends the second model only
  the winner's artifact and BUILD.md (masked brief text, through the router), never fixtures, observations, OCR text,
  keyframes or session stores, and refuses artifact paths shaped like them (and `fixtures/` paths, and any file that
  holds a fixture token, so fixture rows a worker copied never reach a second vendor) before anything runs. It never runs
  `100x shots` or `100x browsers` and never passes a URL.
- **Binding**: the ready receipt carries `gate_100x` (verdict, pin, ledger rows and states, judge status, model, rounds,
  last word). `receipt_hash` covers it, so the deploy approval binds it. `POST /v1/builds/{id}/deploy` refuses (409
  `state_conflict`) a build whose receipt does not carry a passing gate, before any approval is minted.
- **The ledger travels with the branch**: an artifact carries its own `verify/ledger.tsv`, `verify/history.tsv` and
  `verify/red/`. This repo has one too, for the gate's own code. `.100x/` run folders are gitignored.
- **What of `100x finish` applies**: its ledger half (empty, stale, broken or never-failed refuses) and its review half
  (UNREVIEWED is said out loud). Its prototype checks (hero screenshot, screen matrix, asks, polish passes) do not apply
  to a routine, which has no screen.

## Consequences
- A build can pass every check and still not be ready to ship: Needs you, with the reason in plain words.
- Builds are not ready to ship until the `judge_100x` route and a gate image with Node 22+ exist (left for the owner).
- Workers must write properties for their logic and show each failing once on a planted bug; m2-07's worker loads the
  `offload-100x` skill (`skills/offload-100x/SKILL.md`) for that.
- The planted-bug proof is the worker's own `verify/red/<id>.txt`: the gate checks that it exists with a `FAIL` line
  and that the property is green on the real code in a fresh sandbox, but it does not plant the bug again. A worker set
  on faking a property (a red file it typed, a command that always passes) can, and only the second-model judge stands
  in its way. Re-planting the bug in the sandbox (mutation) is a later change.
- The gate's note lands on the `winner` stage, not a stage of its own, so the stage list the Mac and web UI show stays
  as it is.
- A new release of 100x is a reviewed change of the pin (version, commit, SHA-256, NOTICE) and a new run of the
  conformance test.

## Alternatives considered
- Run `100x finish` as is: it refuses any routine (no hero screenshot, no matrix) and honors escape hatches.
- Vendor the CLI sources: about 200 files for the copy, secrets and link linters to read; a pinned release with a
  checked SHA-256 is as auditable.
- Trust the worker's own judge record from its sandbox: the worker writes it, so it could forge it. Only the
  builder's judge counts, as only the fresh verification sandbox's verdict counts.
- Run the CLI on the host: it would run the worker's commands next to the builder's data.

## Sources
100x 0.1.3 `docs/verification.md`, `docs/pipeline.md`, `docs/install.md`, `lib/verify.mjs`, `lib/finish.mjs`,
`skills/100x-judge/SKILL.md`. Slice [m2-16](../../slices/m2-16-100x-deploy-gate/SPEC.md).
