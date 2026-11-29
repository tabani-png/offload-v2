// PIN and REPO: the 100x CLI is pinned to one release by tag commit and SHA-256 (no floating main), only matching bytes
// are unpacked, `.100x/` run folders stay out of git and the ledger is tracked.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../src/hash.ts";
import { parseLedger } from "../../src/gate100x/ledger.ts";
import { GATE_CLI_DIR, HUNDREDX_PIN, PinMismatch, pinnedCliFiles } from "../../src/gate100x/pin.ts";

const ROOT = join(import.meta.dir, "../../../..");
const enc = new TextEncoder();

/** A minimal ustar archive (512-byte headers), gzipped, as npm pack writes it. */
function tgz(entries: Array<{ name: string; text: string; type?: "0" | "5" | "2" }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const e of entries) {
    const body = enc.encode(e.text);
    const h = new Uint8Array(512);
    const put = (off: number, s: string) => h.set(enc.encode(s), off);
    put(0, e.name);
    put(100, "0000644\0");
    put(108, "0000000\0");
    put(116, "0000000\0");
    put(124, body.length.toString(8).padStart(11, "0") + "\0");
    put(136, "00000000000\0");
    put(148, "        ");
    put(156, e.type ?? "0");
    put(257, "ustar\0");
    put(263, "00");
    let sum = 0;
    for (const b of h) sum += b;
    put(148, sum.toString(8).padStart(6, "0") + "\0 ");
    blocks.push(h);
    const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
    padded.set(body);
    blocks.push(padded);
  }
  blocks.push(new Uint8Array(1024));
  const all = new Uint8Array(blocks.reduce((t, b) => t + b.length, 0));
  let o = 0;
  for (const b of blocks) (all.set(b, o), (o += b.length));
  return Bun.gzipSync(all);
}

const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });

describe("m2-16 pin", () => {
  test("PIN: the CLI is pinned to 100x 0.1.3 by tag commit and release SHA-256, never a branch", () => {
    expect(HUNDREDX_PIN).toMatchObject({
      name: "100x-engineer-skill",
      version: "0.1.3",
      tag: "v0.1.3",
      commit: "fb4449ae02c9e2e1c8c9deb20178f419be8b60f2",
      tarball: "100x-engineer-skill-0.1.3.tgz",
      tarball_sha256: "98b7b86d80bd96eaa485f86c4d817f947ed997a60092e1a1b1985aaeab3a8c52",
      license: "MIT",
    });
    expect(HUNDREDX_PIN.url).toBe("https://github.com/DeadInternetStudios/100x-engineer-skill/releases/download/v0.1.3/100x-engineer-skill-0.1.3.tgz");
    expect(JSON.stringify(HUNDREDX_PIN)).not.toMatch(/\b(main|master|latest|HEAD)\b/);
  });

  test("PIN: pinnedCliFiles refuses bytes whose SHA-256 is not the pin, before it unpacks anything", () => {
    expect(() => pinnedCliFiles(enc.encode("not a tarball"))).toThrow(PinMismatch);
    const real = tgz([{ name: "package/bin/100x.mjs", text: "// cli\n" }]);
    expect(() => pinnedCliFiles(real)).toThrow(PinMismatch);
  });

  test("PIN: a matching tarball unpacks into the CLI folder, package/ stripped, files only", () => {
    const t = tgz([
      { name: "package/", text: "", type: "5" },
      { name: "package/bin/100x.mjs", text: "#!/usr/bin/env node\n// cli\n" },
      { name: "package/lib/verify.mjs", text: "export {};\n" },
      { name: "package/link", text: "", type: "2" },
    ]);
    const files = pinnedCliFiles(t, { ...HUNDREDX_PIN, tarball_sha256: sha256Hex(t) });
    expect(files.map((f) => f.path)).toEqual(["100x/bin/100x.mjs", "100x/lib/verify.mjs"]);
    expect(new TextDecoder().decode(files[0]!.bytes)).toContain("// cli");
    expect(GATE_CLI_DIR).toBe("/check/100x");
  });

  test("PIN: an entry that leaves the package folder is refused", () => {
    for (const name of ["package/../evil.mjs", "/etc/passwd", "other/x.mjs"]) {
      const t = tgz([{ name, text: "x" }]);
      expect(() => pinnedCliFiles(t, { ...HUNDREDX_PIN, tarball_sha256: sha256Hex(t) })).toThrow(PinMismatch);
    }
  });

  test("PIN: the fetch script, NOTICE and the ADR name the same version, commit and SHA-256", () => {
    const fetch = readFileSync(join(ROOT, "verify/fetch-100x.sh"), "utf8");
    const notice = readFileSync(join(ROOT, "NOTICE"), "utf8");
    const adr = readFileSync(join(ROOT, "docs/adr/0040-100x-gate-on-the-ok-build-path.md"), "utf8");
    for (const s of [fetch, notice, adr]) {
      expect(s).toContain(HUNDREDX_PIN.tarball_sha256);
      expect(s).toContain(HUNDREDX_PIN.commit);
      expect(s).toContain("0.1.3");
    }
  });
});

describe("m2-16 repo", () => {
  test("REPO: .100x/ run folders are gitignored", () => {
    for (const p of [".100x/run.json", ".100x/cli/bin/100x.mjs", ".100x/review/findings.md"]) expect({ p, code: git("check-ignore", "-q", p).exitCode }).toEqual({ p, code: 0 });
    expect(git("check-ignore", "-q", "verify/ledger.tsv").exitCode).toBe(1);
  });

  test("REPO: verify/ledger.tsv, verify/history.tsv and every red file the ledger names are tracked", () => {
    const rows = parseLedger(readFileSync(join(ROOT, "verify/ledger.tsv"), "utf8"));
    const want = ["verify/ledger.tsv", "verify/history.tsv", ...rows.filter((r) => r.kind !== "waived").map((r) => r.red)];
    for (const p of want) expect({ p, code: git("ls-files", "--error-unmatch", p).exitCode }).toEqual({ p, code: 0 });
  });

  test("REPO: every red file shows its property failing (a FAIL line from the pinned CLI)", () => {
    const rows = parseLedger(readFileSync(join(ROOT, "verify/ledger.tsv"), "utf8")).filter((r) => r.kind !== "waived");
    for (const r of rows) expect({ id: r.id, fail: /^FAIL\s+\S/m.test(readFileSync(join(ROOT, r.red), "utf8")) }).toEqual({ id: r.id, fail: true });
  });
});
