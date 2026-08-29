#!/usr/bin/env bash
# Installs codex-atlas's dependencies and builds it from source into the
# plugin's persistent data directory (${CODEX_PLUGIN_DATA}), which
# survives plugin updates — unlike ${CODEX_PLUGIN_ROOT}, which is
# replaced on every update and should be treated as read-only/ephemeral.
#
# Runs on every SessionStart (see hooks/hooks.json) but is a fast no-op
# after the first successful run: it only reinstalls/rebuilds when the
# bundled package.json differs from the copy left in the data directory
# (i.e. first run, or a plugin update that bumped a dependency).
set -euo pipefail

ROOT="${CODEX_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:?either CODEX_PLUGIN_ROOT or CLAUDE_PLUGIN_ROOT must be set — this script must run as a codex-atlas plugin hook}}"
DATA="${CODEX_PLUGIN_DATA:-${CLAUDE_PLUGIN_DATA:?either CODEX_PLUGIN_DATA or CLAUDE_PLUGIN_DATA must be set — this script must run as a codex-atlas plugin hook}}"

mkdir -p "$DATA"

if diff -q "$ROOT/package.json" "$DATA/package.json" >/dev/null 2>&1 && [ -f "$DATA/dist/cli.js" ]; then
  exit 0
fi

setup() {
  cd "$DATA"
  cp "$ROOT/package.json" .
  if [ -f "$ROOT/package-lock.json" ]; then
    cp "$ROOT/package-lock.json" .
  fi
  # npm ships with its own node; remember its bin dir so the `tsc`
  # we run next can find a matching node interpreter. Some Codex/
  # Claude plugin runtimes invoke this script with a minimal PATH
  # that doesn't include node itself, only npm.
  local npm_bin
  npm_bin="$(dirname "$(command -v npm)")"
  export PATH="$npm_bin:$DATA/node_modules/.bin:$PATH"
  npm install --no-audit --no-fund --loglevel=error
  rm -rf "$DATA/dist"
  "$DATA/node_modules/.bin/tsc" -p "$ROOT/tsconfig.json" --outDir "$DATA/dist"
}

if setup; then
  echo "codex-atlas: ready." >&2
  exit 0
else
  # Remove the copied manifest so the diff check above fails next time,
  # forcing a retry instead of silently staying broken.
  rm -f "$DATA/package.json"
  echo "codex-atlas: setup failed — will retry next session. To retry now, run:" >&2
  echo "  bash \"$ROOT/scripts/plugin-setup.sh\"" >&2
  exit 1
fi
