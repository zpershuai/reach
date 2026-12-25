#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked --workspace --bins
npm run build --prefix packages/reach-rpc
# Only stage test inputs. Never mount a workspace, deployment or real keyring.
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
# A listener on the host has no PID in the disposable container. Its UID
# must still be authenticated, just as for separate Vault and Engine containers.
cargo test --locked --no-run --lib -p reach-rpc --message-format=json >"$stage/build.json"
python3 - "$stage/build.json" "${REACH_TEST_IMAGE:-ubuntu:22.04}" <<'PYTHON'
import json, os, socket, subprocess, sys, tempfile
with open(sys.argv[1]) as build:
    binary, = [r["executable"] for r in map(json.loads, build)
               if r.get("executable") and r["target"]["name"] == "reach_rpc" and r["profile"]["test"]]
with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as listener:
    path = directory + "/peer.sock"
    listener.bind(path)
    listener.listen()
    subprocess.run(["docker", "run", "--rm", "--network", "none", "--security-opt=no-new-privileges",
                    "--mount", f"type=bind,src={path},dst=/tmp/peer.sock,readonly",
                    "--mount", f"type=bind,src={binary},dst=/test-peer,readonly",
                    "-e", f"REACH_TEST_PEER_UID={os.getuid()}", sys.argv[2],
                    "/test-peer", "--ignored", "--exact",
                    "credential::local::tests::authenticates_peer_in_another_pid_namespace"], check=True, timeout=60)
PYTHON
rm -f "$stage/build.json"
cp target/debug/{engine,reach-vault,reach-synthetic,reach-browser,reach-credential-remove} "$stage/"
cp "$(command -v node)" "$stage/node"
cp scripts/test-credential-linux.mjs scripts/test-credential-relay.mjs packages/gateway-console/src/credential-envelope.ts packages/reach-rpc/src/credential-signing.ts "$stage/"
mkdir "$stage/node_modules"
cp -R packages/reach-rpc/dist packages/reach-rpc/package.json "$stage/"
cp -R packages/reach-rpc/node_modules/zod "$stage/node_modules/"
cp -R packages/gateway-console/node_modules/@hpke packages/reach-rpc/node_modules/ws "$stage/node_modules/"
# Use a matching Ubuntu test image. Stage packaged binaries and link dependencies only.
mkdir "$stage/runtime"
for binary in /usr/bin/{secret-tool,gdbus,gnome-keyring-daemon,dbus-daemon}; do
  cp -L --parents "$binary" "$stage/runtime"
  ldd "$binary" | awk '$2=="=>" && $3~/^\// {print $3}' | while read -r lib; do
    cp -L --parents "$lib" "$stage/runtime"
  done
done
if [[ "${REACH_TEST_BROWSER:-0}" == 1 ]]; then
  chrome="${REACH_TEST_CHROME_DIR:-/opt/google/chrome}"
  cp -L --parents /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf "$stage/runtime"
  mkdir -p "$stage/runtime/etc/fonts"
  echo "<fontconfig><dir>/usr/share/fonts</dir><cachedir>/tmp/fonts</cachedir></fontconfig>" > "$stage/runtime/etc/fonts/fonts.conf"
  mkdir -p "$stage/runtime/opt/google/chrome/locales"
  cp "$chrome"/{chrome,chrome_crashpad_handler,chrome_100_percent.pak,chrome_200_percent.pak,icudtl.dat,resources.pak,v8_context_snapshot.bin,libEGL.so,libGLESv2.so} "$stage/runtime/opt/google/chrome/"
  cp "$chrome/locales/en-US.pak" "$stage/runtime/opt/google/chrome/locales/"
  ldd "$chrome/chrome" | awk '$2=="=>" && $3~/^\// {print $3}' | while read -r lib; do
    cp -L --parents "$lib" "$stage/runtime"
  done
  cp -L --parents /usr/bin/openssl "$stage/runtime"
  ldd /usr/bin/openssl | awk '$2=="=>" && $3~/^\// {print $3}' | while read -r lib; do
    cp -L --parents "$lib" "$stage/runtime"
  done
fi
docker run --rm --network none --security-opt=no-new-privileges --mount "type=bind,src=$stage,dst=/inputs,readonly" \
  "${REACH_TEST_IMAGE:-ubuntu:22.04}" bash -ec '
  mkdir /test
  cp -R /inputs/. /test/
  if test -d /test/runtime/opt; then cp -R /test/runtime/opt/. /opt/; cp -R /test/runtime/etc/. /etc/; fi
  cp -R /test/runtime/usr/. /usr/
  if test -d /test/runtime/lib; then cp -R /test/runtime/lib/. /lib/; fi
  useradd -u 12003 -d /private fixture
  cd /test
  chmod 755 engine reach-vault reach-synthetic reach-browser reach-credential-remove node
  exec ./node test-credential-linux.mjs'
