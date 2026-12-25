#!/usr/bin/env bash
# Build a private, opt-in device bundle. Never append files to the Engine release.
set -euo pipefail
repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$repo_root"
[[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]] || exit 1
output="${1:?Supply a new private output directory}"
mkdir -m 700 "$output"
output="$(cd "$output" && pwd)"
target=x86_64-unknown-linux-musl
export CC_x86_64_unknown_linux_musl="${CC_x86_64_unknown_linux_musl:-musl-gcc}"
source scripts/rust-release-flags.sh
cargo build --release --locked --target "$target" -p reach-rpc --bin reach-vault \
  -p reach-consumer --bin reach-synthetic --bin reach-browser --bin reach-credential-remove
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
bins=(reach-vault reach-browser reach-credential-remove reach-synthetic)
for name in "${bins[@]}"; do
  file "${CARGO_TARGET_DIR:-target}/$target/release/$name" | grep -E 'static-pie linked|statically linked'
  install -m 755 "${CARGO_TARGET_DIR:-target}/$target/release/$name" "$work/$name"
done
"$work/reach-browser" --package "$work/extension"
python3 - "$work/extension" <<'PY'
import base64, hashlib, json, sys
from pathlib import Path
root = Path(sys.argv[1])
manifest = json.loads((root/'manifest.json').read_text())
identity = hashlib.sha256(base64.b64decode(manifest['key'], validate=True)).hexdigest()[:32]
extension = ''.join(chr(97 + int(c, 16)) for c in identity)
host = json.loads((root/'org.reach.private_login.json').read_text())
if host['allowed_origins'] != [f'chrome-extension://{extension}/']:
    raise ValueError('Native host and extension identities differ')
PY
python3 scripts/package-notices.py engine "$work" --rust-version "$(rustc --version | cut -d' ' -f2)" \
  ${REACH_NOTICE_ARCHIVES:+--archives "$REACH_NOTICE_ARCHIVES"}
(
  cd "$work"
  sha256sum "${bins[@]}" LICENSE THIRD_PARTY_NOTICES.txt third-party-licenses.tgz > SHA256SUMS
  sha256sum --check SHA256SUMS
  tar -czf "$output/vault-linux-x64-musl.tgz" "${bins[@]}" SHA256SUMS LICENSE THIRD_PARTY_NOTICES.txt third-party-licenses.tgz
)
(cd "$output" && sha256sum vault-linux-x64-musl.tgz > SHA256SUMS)
