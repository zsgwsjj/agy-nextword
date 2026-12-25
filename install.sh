#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="${HOME}/.gemini/config/plugins/agy-nextword"

echo "[agy-nextword] Installing dependencies..."
cd "$REPO_DIR"
npm install

echo "[agy-nextword] Building MCP App UI bundles..."
npm run build

echo "[agy-nextword] Linking plugin to ${PLUGIN_DIR}..."
mkdir -p "$(dirname "$PLUGIN_DIR")"
ln -sfn "$REPO_DIR" "$PLUGIN_DIR"

echo ""
echo "Done! agy-nextword is now linked at: ${PLUGIN_DIR}"
echo "Refresh or restart Antigravity if the plugin does not appear immediately."
echo "Open the side pane '+' menu -> 'Next Prompt', or start chatting to see the inline pill."
