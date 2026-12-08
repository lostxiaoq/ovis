#!/usr/bin/env bash
# Runs tui-hc/bench/bench.ts on a check machine (ovis-remote-check <worktree> -- bash tui-hc/bench/run-vm.sh):
# today's `ovis tui` (this checkout), the hc attach prototype, and 0.5.15's `ovis tui`, each on its own isolated hc 0.1.23.
set -euo pipefail
root=$(pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/tuihc.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch"

curl -fsSL --retry 3 https://releases.herdr.dev/core/0.1.23/herdr-core-linux-x86_64.tar.gz -o "$scratch/hc.tgz"
echo "c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d  $scratch/hc.tgz" | sha256sum -c - >&2
tar -xzf "$scratch/hc.tgz" -C "$scratch" herdr-core
"$scratch/herdr-core" --version >&2

mkdir "$scratch/v0515"
{ git archive v0.5.15 2>/dev/null || git --git-dir "$HOME/ovis-remote/mirror.git" archive v0.5.15; } | tar -x -C "$scratch/v0515"
(cd "$scratch/v0515" && bun install --frozen-lockfile >/dev/null 2>&1)

claude=""
if [ "${BENCH_WITH_CLAUDE:-1}" = 1 ]; then
  mkdir "$scratch/claude"
  if (cd "$scratch/claude" && echo '{}' > package.json && bun add @anthropic-ai/claude-code >/dev/null 2>&1); then
    bin=$(find "$scratch/claude/node_modules/@anthropic-ai/claude-code" -maxdepth 2 \( -name cli.js -o -name claude \) -type f | head -n 1)
    [ -n "$bin" ] && claude="$bin"
  fi
  echo "claude code: ${claude:-not installed}" >&2
fi

echo "typecheck tui-hc:" >&2
bun x tsc -p tui-hc/tsconfig.json --noEmit >&2 && echo "typecheck ok" >&2 || echo "typecheck FAILED" >&2

BENCH_CLAUDE="$claude" bun tui-hc/bench/bench.ts --hc "$scratch/herdr-core" \
  --variant "main=$root/scripts/plugin.ts:tui" \
  --variant "hc-attach=$root/tui-hc/main.ts" \
  --variant "v0.5.15=$scratch/v0515/scripts/plugin.ts:tui"
