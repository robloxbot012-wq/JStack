#!/usr/bin/env bash
set -euo pipefail

# Cross-platform installer for Linux / macOS / Cursor Cloud (Background Agent) containers.
# Zero PowerShell, zero Tailscale/VPN required.
# Optional env vars for remote ServerPC qwen4 access:
#   LOCAL_AIDE_URL="https://..."
#   LOCAL_AIDE_TOKEN="<bearer-token>"

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${LOCAL_AIDE_DIR:-$HOME/.local-aide}"
CURSOR_DIR="$HOME/.cursor"
NODE_BIN="$(command -v node || true)"

if [ -z "$NODE_BIN" ]; then
  echo "local-aide: node is required (Node.js >= 18) but was not found on PATH." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR/scripts" "$INSTALL_DIR/state" "$CURSOR_DIR/rules" "$CURSOR_DIR/agents"
cp -f "$SRC_DIR/scripts/"*.mjs "$INSTALL_DIR/scripts/"

if [ -n "${LOCAL_AIDE_URL:-}" ]; then
  cat > "$INSTALL_DIR/config.json" <<EOF
{
  "remoteUrl": "${LOCAL_AIDE_URL}",
  "remoteToken": "${LOCAL_AIDE_TOKEN:-}"
}
EOF
  chmod 600 "$INSTALL_DIR/config.json"
fi

# Merge/write ~/.cursor/mcp.json
"$NODE_BIN" -e '
const fs = require("fs");
const path = process.argv[1];
const nodeBin = process.argv[2];
const mcpScript = process.argv[3];
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path, "utf8")); } catch {}
cfg.mcpServers = cfg.mcpServers || {};
cfg.mcpServers["local-aide"] = { command: nodeBin, args: [mcpScript] };
fs.writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "$CURSOR_DIR/mcp.json" "$NODE_BIN" "$INSTALL_DIR/scripts/local-aide-mcp.mjs"

# Write portable ~/.cursor/hooks.json
cat > "$CURSOR_DIR/hooks.json" <<EOF
{
  "version": 1,
  "hooks": {
    "beforeSubmitPrompt": [
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/guard-read-hook.mjs\" --platform cursor --mode optout",
        "timeout": 3
      }
    ],
    "preToolUse": [
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/guard-read-hook.mjs\" --platform cursor",
        "matcher": "^Read$",
        "timeout": 5
      },
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/guard-write-hook.mjs\" --platform cursor",
        "matcher": "^(Write|StrReplace|Edit|EditNotebook)$",
        "timeout": 5
      },
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/guard-swarm-hook.mjs\" --platform cursor",
        "matcher": "^Task$",
        "timeout": 5
      },
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/guard-command-hook.mjs\" --platform cursor",
        "matcher": "^(Shell|Grep|Glob)$",
        "timeout": 5
      }
    ],
    "subagentStart": [
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/guard-swarm-hook.mjs\" --platform cursor",
        "timeout": 5
      }
    ],
    "postToolUse": [
      {
        "command": "\"$NODE_BIN\" \"$INSTALL_DIR/scripts/track-local-call.mjs\"",
        "matcher": "local_|Shell|CallMcpTool|MCP|mcp_",
        "timeout": 3
      }
    ]
  }
}
EOF

echo "local-aide installed cleanly into $INSTALL_DIR (node=$NODE_BIN)"
echo "Cursor MCP + hooks configured in $CURSOR_DIR"
