# verify/: this repo's 100x ledger

The 100x ledger of the 100x gate's own code (slice
[m2-16](../slices/m2-16-100x-deploy-gate/SPEC.md), [ADR 0040](../docs/adr/0040-100x-gate-on-the-ok-build-path.md)),
in the file format of [100x](https://github.com/DeadInternetStudios/100x-engineer-skill) 0.1.3 (MIT).

- `ledger.tsv`: one row per property, the code it covers and a hash of that code. Tracked, so it travels with the branch.
- `history.tsv`: every add, run and sync, appended.
- `red/<id>.txt`: the run of each property on a planted bug, with its `FAIL` line.
- `fetch-100x.sh`: downloads the pinned release file, checks its SHA-256, unpacks it into a cache folder outside the
  repo and prints the CLI's path. `.100x/` (100x run folders) is gitignored.

The m2-16 test suite fails when a covered file changed after its last sync (`LEDGER:` test). To change covered code:

```bash
X="$(bash verify/fetch-100x.sh)"                       # needs curl, tar and Node 22+
node "$X" verify status --root .                         # what is stale
node "$X" verify run <id> --root .                       # run it on the code as it is now
node "$X" verify sync <id> --note "<what you read and why the property still holds>" --root .
```

`verify run` runs each row's command, like `npm test` runs a script: read the ledger first.
