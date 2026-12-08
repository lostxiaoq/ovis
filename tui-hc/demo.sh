#!/usr/bin/env bash
# Try the hc attach prototype on a throwaway hc session (never your own): bash tui-hc/demo.sh
# Two workspaces with a shell each. Enter opens one, ctrl+\ comes back, 1/2 jump, q quits; the session and its
# folder are removed on the way out.
set -euo pipefail
cd "$(dirname "$0")/.."
hc_bin=${OVIS_HC_BIN:-$(command -v herdr-core-real || command -v hc)}
root=$(mktemp -d "${TMPDIR:-/tmp}/tuihc-demo.XXXXXX")
unset HC_TERMINAL_SOCKET HC_SCOPE HC_TERMINAL_ID HC_SOCKET HC_SESSION HERDR_ENV HERDR_SOCKET
export HC_SESSION="demo$$" HC_SOCKET="$root/run/hc.sock"
export XDG_RUNTIME_DIR="$root/run" XDG_STATE_HOME="$root/state" XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data"
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
mkdir -p "$XDG_CONFIG_HOME/herdr-core"
printf 'notes = false\n' > "$XDG_CONFIG_HOME/herdr-core/config.toml"
cleanup() {
  "$hc_bin" server stop >/dev/null 2>&1 || true
  rm -rf -- "$root"
  echo "demo session $HC_SESSION stopped and removed"
}
trap cleanup EXIT
"$hc_bin" server start >/dev/null
"$hc_bin" run --bg --name demo-a --label herdr.space=ws1 --label ovis.workspace=demo-a --cwd "$PWD" bash >/dev/null
"$hc_bin" run --bg --name demo-b --label herdr.space=ws2 --label ovis.workspace=demo-b --cwd "$PWD" bash >/dev/null
"$hc_bin" send demo-a "echo 'demo-a: try htop, then ctrl+\\ to go back'" >/dev/null
"$hc_bin" send demo-b "echo 'demo-b: a second agent pane'" >/dev/null
OVIS_HC_BIN="$hc_bin" bun tui-hc/main.ts
