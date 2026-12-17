#!/usr/bin/env bash
set -euo pipefail

# Cross-platform installer for Linux / macOS / Cursor Cloud (Background Agent) containers.
# Zero PowerShell, zero Tailscale/VPN required.
# Optional env vars for remote ServerPC qwen4 access:
#   LOCAL_AIDE_URL="https://..."
#   LOCAL_AIDE_TOKEN="<bearer-token>"

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${LOCAL_AIDE_DIR:-$HOME/.local-aide}"
NODE_BIN="$(command -v node || true)"

if [ -z "$NODE_BIN" ]; then
  echo "local-aide: node is required (Node.js >= 18) but was not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])')"
if [ "${NODE_MAJOR:-0}" -lt 18 ]; then
  echo "local-aide: Node.js >= 18 is required (found $("$NODE_BIN" -v))." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR/scripts" "$INSTALL_DIR/state" "$INSTALL_DIR/hooks" "$INSTALL_DIR/rules" "$INSTALL_DIR/agents" "$INSTALL_DIR/skills/local-aide" "$INSTALL_DIR/device-modes" "$INSTALL_DIR/monitor"

# Copy runtime scripts (excluding test verify-* scripts)
for f in "$SRC_DIR/scripts/"*.mjs; do
  base="$(basename "$f")"
  case "$base" in
    verify-*|run-all-verify.mjs) continue ;;
  esac
  cp -f "$f" "$INSTALL_DIR/scripts/$base"
done

for f in swarm-config.json mirror-manifest.json config.example.json README.md; do
  [ -f "$SRC_DIR/$f" ] && cp -f "$SRC_DIR/$f" "$INSTALL_DIR/$f"
done
[ -f "$SRC_DIR/monitor/verify-mirror.mjs" ] && cp -f "$SRC_DIR/monitor/verify-mirror.mjs" "$INSTALL_DIR/monitor/verify-mirror.mjs"
[ -d "$SRC_DIR/hooks" ] && cp -f "$SRC_DIR/hooks/"*.json "$INSTALL_DIR/hooks/" 2>/dev/null || true
[ -d "$SRC_DIR/rules" ] && cp -f "$SRC_DIR/rules/"* "$INSTALL_DIR/rules/" 2>/dev/null || true
[ -d "$SRC_DIR/agents" ] && cp -f "$SRC_DIR/agents/"* "$INSTALL_DIR/agents/" 2>/dev/null || true
[ -d "$SRC_DIR/skills/local-aide" ] && cp -f "$SRC_DIR/skills/local-aide/"* "$INSTALL_DIR/skills/local-aide/" 2>/dev/null || true
[ -d "$SRC_DIR/device-modes" ] && cp -f "$SRC_DIR/device-modes/"* "$INSTALL_DIR/device-modes/" 2>/dev/null || true

if [ -n "${LOCAL_AIDE_URL:-}" ]; then
  "$NODE_BIN" -e '
const fs = require("fs");
const [cfgPath, url, token] = process.argv.slice(1);
const data = { remoteUrl: url, remoteToken: token };
fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
' "$INSTALL_DIR/config.json" "${LOCAL_AIDE_URL}" "${LOCAL_AIDE_TOKEN:-}"
  chmod 600 "$INSTALL_DIR/config.json"
fi

# Idempotently merge Cursor & Antigravity configs (BOM-free, preserves third-party hooks & MCP servers)
"$NODE_BIN" "$INSTALL_DIR/scripts/install-config.mjs" --root "$INSTALL_DIR" --node "$NODE_BIN" --cursor-dir "$HOME/.cursor"

# Verify installation offline
"$NODE_BIN" "$INSTALL_DIR/scripts/doctor.mjs" --offline || true

echo "local-aide installed into $INSTALL_DIR"
if [ -n "${LOCAL_AIDE_URL:-}" ]; then
  echo "  Remote HTTPS gateway configured: ${LOCAL_AIDE_URL}"
else
  echo "  Offline zero-LLM AST/search mode active (set LOCAL_AIDE_URL + LOCAL_AIDE_TOKEN for remote ServerPC qwen4)."
fi
