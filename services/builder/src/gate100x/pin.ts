// The pinned 100x CLI (DeadInternetStudios/100x-engineer-skill, MIT, Node 22+), slice m2-16 and ADR 0040.
// One release, by tag commit and the SHA-256 of its release file. No floating main, no npm range. The gate's sandbox
// gets the CLI read-only in /check/100x, unpacked here from bytes whose hash is the pin; anything else is refused before
// it is unpacked. verify/fetch-100x.sh fetches the same file for local use.
import { gunzipSync } from "node:zlib";
import { sha256Hex } from "../hash.ts";
import type { SandboxFile } from "../sandbox/provider.ts";

export interface HundredxPin {
  name: string;
  version: string;
  tag: string;
  /** The commit the tag names, so the source can be read at exactly this release. */
  commit: string;
  tarball: string;
  tarball_sha256: string;
  url: string;
  license: "MIT";
  node: string;
}

export const HUNDREDX_PIN: Readonly<HundredxPin> = Object.freeze({
  name: "100x-engineer-skill",
  version: "0.1.3",
  tag: "v0.1.3",
  commit: "fb4449ae02c9e2e1c8c9deb20178f419be8b60f2",
  tarball: "100x-engineer-skill-0.1.3.tgz",
  tarball_sha256: "98b7b86d80bd96eaa485f86c4d817f947ed997a60092e1a1b1985aaeab3a8c52",
  url: "https://github.com/DeadInternetStudios/100x-engineer-skill/releases/download/v0.1.3/100x-engineer-skill-0.1.3.tgz",
  license: "MIT",
  node: ">=22",
});

/** Where the CLI sits in the gate sandbox (read-only, like the checks). */
export const GATE_CLI_DIR = "/check/100x";
/** The CLI command: Node 22+ in the gate image runs the pinned bin/100x.mjs. */
export const GATE_CLI_ARGV: readonly string[] = Object.freeze(["node", `${GATE_CLI_DIR}/bin/100x.mjs`]);

export class PinMismatch extends Error {}

const dec = new TextDecoder();
const field = (h: Uint8Array, off: number, len: number) => {
  const b = h.subarray(off, off + len);
  const z = b.indexOf(0);
  return dec.decode(z < 0 ? b : b.subarray(0, z));
};

/**
 * The CLI's files for /check, from the release file. Refuses bytes whose SHA-256 is not the pin before unpacking, and
 * any entry outside `package/`. Regular files only (folders and links are skipped). Paths are `100x/<path in package>`.
 */
export function pinnedCliFiles(tgz: Uint8Array, pin: Readonly<HundredxPin> = HUNDREDX_PIN): SandboxFile[] {
  if (sha256Hex(tgz) !== pin.tarball_sha256) throw new PinMismatch(`the 100x release file is not ${pin.tarball} (SHA-256 differs)`);
  let tar: Uint8Array;
  try {
    tar = new Uint8Array(gunzipSync(tgz));
  } catch {
    throw new PinMismatch("the 100x release file is not a gzip archive");
  }
  const out: SandboxFile[] = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const prefix = field(h, 345, 155);
    const name = prefix === "" ? field(h, 0, 100) : `${prefix}/${field(h, 0, 100)}`;
    const size = parseInt(field(h, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156] ?? 48);
    if (!Number.isFinite(size) || size < 0) throw new PinMismatch("the 100x release file has a bad entry");
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (!name.startsWith("package/") || name.split("/").some((p) => p === "..")) throw new PinMismatch("the 100x release file has an entry outside its package folder");
    if (type !== "0" && type !== "\0") continue;
    const rel = name.slice("package/".length);
    if (rel === "" || rel.endsWith("/")) continue;
    out.push({ path: `100x/${rel}`, bytes: new Uint8Array(body) });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}
