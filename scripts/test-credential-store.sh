#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test_bin=$(cargo test --locked -p reach-consumer --lib --no-run --message-format=json | node -e '
const lines=require("fs").readFileSync(0,"utf8").trim().split("\n").map(JSON.parse);
console.log(lines.find(line=>line.executable && line.profile.test).executable)')
root=$(mktemp -d)
export HOME=$root XDG_RUNTIME_DIR=$root XDG_DATA_HOME=$root/data XDG_CONFIG_HOME=$root/config DBUS_SESSION_BUS_ADDRESS=unix:path=$root/bus
unset DISPLAY WAYLAND_DISPLAY GNOME_KEYRING_CONTROL
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --nofork --nopidfile &
bus=$!
trap 'kill "$bus" "${keyring:-}" 2>/dev/null || true; rm -rf -- "$root"' EXIT
sleep .15
printf fixture | gnome-keyring-daemon --unlock --foreground --components=secrets > /dev/null &
keyring=$!
sleep .3
REACH_FIXTURE_DIR="$root" "$test_bin" --ignored --exact store::tests::isolated_store
