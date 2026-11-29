---
name: offload-100x
description: "Use inside an Offload build worker (OK, build) to keep the 100x ledger of the tool you build, so the 100x gate can mark it ready to ship. Covers verify cover, NO RULE, planted bugs, red files and sync. Not for prototypes."
license: MIT
metadata:
  slice: m2-16-100x-deploy-gate
  hundredx: "0.1.3 (tag v0.1.3, commit fb4449ae02c9e2e1c8c9deb20178f419be8b60f2)"
---

# Offload build: keep the 100x ledger

The tool you build is judged twice after its checks pass. First the 100x gate reads `verify/ledger.tsv` in your
artifact and re-runs every property in a fresh sandbox with the pinned 100x CLI. Then a second model, not you, asks
"is this ready to ship? Be brutal". Your own judge rounds, if you run any, are advisory: only the gate's judge counts.
The decision record is [ADR 0040](../../docs/adr/0040-100x-gate-on-the-ok-build-path.md).

Done when `100x verify status` says `holds` for every property and `100x verify cover` finds no NO RULE.

## Steps

1. Test first, as BUILD.md says. The frozen `accept.test.ts` comes first; the ledger comes on top of it.
2. Before you write or change a file with logic, run `100x verify cover <file>`. NO RULE means: write a property now.
3. State one property per thing that can be false: state, transitions, preconditions, postconditions, invariants,
   liveness (`100x ref properties` explains the six). "Handles slugs correctly" is not a property. "The slug of a title
   with spaces has single dashes and no capital letters" is.
4. `100x verify add <id> --kind <kind> --property "<sentence>" --covers <files> --command "bun test <test file>" --level <exhaustive|bounded|sampled>`.
5. Plant one bug in a throwaway copy of the covered code, run `100x verify run <id>`, and save that output, with its
   `FAIL` line, in `verify/red/<id>.txt`. Undo the bug. A property that never failed proves nothing and the gate
   refuses it.
6. `100x verify run <id>` on the real code until it passes, then `100x verify sync <id> --note "<what you read>"`.
7. After any later edit to covered code the property is stale: run it again, read the change, sync again.

## Never

- Never write "no verification" anywhere in your files, and never set `verify.enabled` or `review.enabled` false. The
  gate refuses every escape hatch on an approved build.
- Never ship a `.100x/` folder in the artifact. Run folders stay outside it.
- Never ship `node_modules/`, `vendor/` or a `fixtures/` folder (also not `tests/fixtures/`): the gate counts vendored
  code as code that needs a property, and refuses fixture paths and fixture tokens outright. Write small synthetic
  test data inline in your tests instead.
- Never waive a code file. A waiver does not excuse logic in the gate; write the property. Every source file that is
  not a test needs one, wherever it sits (`vendor/`, `dist/`, `*.config.ts`, `.sh`, `.sql` too).
- Never copy fixtures (or any `tok_` token from them) into the artifact, and never put screen frames, OCR text, session
  data, images or databases in it. The gate refuses those paths,
  and nothing of the user's screen may reach a second model.
- Never run `100x shots` or `100x browsers`. A routine has no screen.
