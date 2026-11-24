#!/usr/bin/env bash
# Per-project status from GitHub and T3: scripts/status.sh <t3shepherd|poolrad|lookingglass> [--json]
# Deterministic, no LLM, one project per run. See docs/status.md.
set -euo pipefail
exec node --no-warnings "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/status.mjs" "$@"
