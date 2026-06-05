#!/usr/bin/env bash
# bin/start.sh — Launch the AI Design Harness TUI with .env loaded AND
# opencode.json's `{env:...}` placeholders pre-resolved.
#
# Why both?
# ---------
# OpenCode's documented `{env:VAR}` substitution does NOT reliably run on
# every field across versions (notably observed: `agent.<name>.model` on
# OpenCode 1.15.5 leaks the literal placeholder through to the model
# resolver, producing "Model not found: {env:DESIGN_LLM_BUILDER_MODEL}/.").
# To make the harness work regardless of OpenCode's substitution behavior,
# this script:
#
#   1. Sources `.env` (so DESIGN_IMAGE_* and other runtime env vars are
#      exported into the child process the way image_generate / image_edit
#      and the headless runner expect them).
#   2. Invokes `bin/resolve-config.mjs`, which reads opencode.json, walks
#      the JSON text, and substitutes every `{env:VAR}` (and `{file:...}`)
#      placeholder against the now-populated process environment.
#   3. Captures the fully-resolved JSON into `OPENCODE_CONFIG_CONTENT`,
#      which OpenCode treats as the highest non-managed config priority
#      (https://opencode.ai/docs/config/#variable-overrides). This bypasses
#      opencode.json on disk entirely and avoids any substitution edge case.
#   4. Hands off to `opencode` (or any subcommand you pass).
#
# Usage:
#   ./bin/start.sh                # launch TUI; then type /design "<brief>"
#   ./bin/start.sh run --model X "..."    # run any opencode subcommand
#
# Compatible with bash and zsh. Windows users: see the PowerShell equivalent
# bin/start.ps1.
set -euo pipefail

# Locate project root (one level up from bin/).
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
cd "$PROJECT_ROOT"

if [[ -f .env ]]; then
  # shellcheck disable=SC1091
  set -a
  source .env
  set +a
  echo "[start.sh] Loaded .env from $PROJECT_ROOT" >&2
else
  echo "[start.sh] No .env file found at $PROJECT_ROOT — relying on shell-exported vars." >&2
fi

# Validate the critical LLM vars are non-empty so the user gets a clear
# error here instead of an opaque failure from OpenCode.
for var in DESIGN_LLM_BUILDER_MODEL DESIGN_LLM_VERIFIER_MODEL; do
  if [[ -z "${!var:-}" ]]; then
    echo "[start.sh] ERROR: $var is empty. See .env.example." >&2
    exit 2
  fi
done

# DESIGN_LLM_BASE_URL / DESIGN_LLM_API_KEY are only required when the model
# IDs point at the bundled "design_harness" custom provider — and only when
# the provider definition lives in *this* opencode.json (it may instead be
# declared in your global ~/.config/opencode/opencode.json). Warn if a
# design_harness model is set, this project's opencode.json declares the
# provider, AND the base URL is empty.
if [[ "${DESIGN_LLM_BUILDER_MODEL:-}" == design_harness/* || "${DESIGN_LLM_VERIFIER_MODEL:-}" == design_harness/* ]]; then
  if grep -q '"design_harness"' opencode.json 2>/dev/null; then
    if [[ -z "${DESIGN_LLM_BASE_URL:-}" ]]; then
      echo "[start.sh] ERROR: a model is set to design_harness/* and opencode.json declares" >&2
      echo "           the provider, but DESIGN_LLM_BASE_URL is empty. Set it in .env or" >&2
      echo "           remove the provider from opencode.json (see .env.example Setup A/C)." >&2
      exit 2
    fi
  fi
fi

# Pre-resolve opencode.json placeholders and feed the result via the
# OPENCODE_CONFIG_CONTENT env var (highest non-managed priority).
if ! command -v node >/dev/null 2>&1; then
  echo "[start.sh] ERROR: 'node' not found on PATH. Install Node 20+ and retry." >&2
  exit 2
fi

RESOLVED_CONFIG="$(node "$PROJECT_ROOT/bin/resolve-config.mjs")"
if [[ -z "$RESOLVED_CONFIG" ]]; then
  echo "[start.sh] ERROR: resolve-config.mjs produced empty output. Aborting." >&2
  exit 2
fi
export OPENCODE_CONFIG_CONTENT="$RESOLVED_CONFIG"
echo "[start.sh] Pre-resolved opencode.json → OPENCODE_CONFIG_CONTENT ($(printf '%s' "$RESOLVED_CONFIG" | wc -c | tr -d ' ') bytes)" >&2

exec opencode "$@"
