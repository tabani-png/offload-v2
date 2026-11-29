#!/usr/bin/env bash
# fetch-100x.sh [dest]: downloads the pinned 100x CLI release file (DeadInternetStudios/100x-engineer-skill, MIT) and
# checks its SHA-256 before anything is unpacked, then unpacks it into dest (default: a cache folder outside the repo,
# so no third-party file lands in the worktree) and prints the path of its bin/100x.mjs. A dest that already holds this
# release (its stamp names the pinned SHA-256) is reused without a download. Slice m2-16, ADR 0040. The pin is the
# one services/builder/src/gate100x/pin.ts holds; a test keeps them equal. No floating main: tag v0.1.3 is commit fb4449ae02c9e2e1c8c9deb20178f419be8b60f2.
# Needs curl, tar and Node 22+ to run the CLI. Bash 3.2.
#   node "$(bash verify/fetch-100x.sh)" verify status --root .
set -euo pipefail
HUNDREDX_VERSION="0.1.3"
HUNDREDX_COMMIT="fb4449ae02c9e2e1c8c9deb20178f419be8b60f2"
HUNDREDX_SHA256="98b7b86d80bd96eaa485f86c4d817f947ed997a60092e1a1b1985aaeab3a8c52"
URL="https://github.com/DeadInternetStudios/100x-engineer-skill/releases/download/v$HUNDREDX_VERSION/100x-engineer-skill-$HUNDREDX_VERSION.tgz"
DEST="${1:-${XDG_CACHE_HOME:-$HOME/.cache}/offload-100x/$HUNDREDX_VERSION}"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

if [ -f "$DEST/bin/100x.mjs" ] && [ "$(cat "$DEST/.offload-sha256" 2>/dev/null || true)" = "$HUNDREDX_SHA256" ]; then
  printf '%s\n' "$DEST/bin/100x.mjs"
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl --fail --silent --show-error --location --proto '=https' --output "$work/100x.tgz" "$URL"
got="$(sha256_of "$work/100x.tgz")"
if [ "$got" != "$HUNDREDX_SHA256" ]; then
  echo "100x: checksum mismatch for 100x $HUNDREDX_VERSION (tag commit $HUNDREDX_COMMIT, got $got); not used" >&2
  exit 1
fi
rm -rf "$DEST"
mkdir -p "$DEST"
tar -xzf "$work/100x.tgz" -C "$DEST" --strip-components=1
[ -f "$DEST/bin/100x.mjs" ] || { echo "100x: the release file has no bin/100x.mjs" >&2; exit 1; }
printf '%s\n' "$HUNDREDX_SHA256" > "$DEST/.offload-sha256"
printf '%s\n' "$DEST/bin/100x.mjs"
