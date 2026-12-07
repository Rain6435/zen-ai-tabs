#!/usr/bin/env bash
# Builds dist/zen-ai-tabs.xpi (WebExtension zip with manifest.json at root).
# Validates WebExtension manifest and Sine mod JSON files.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
rm -f dist/zen-ai-tabs.xpi
zip -r -X -q dist/zen-ai-tabs.xpi manifest.json src -x '*.DS_Store'
node -e '
const fs = require("fs");
for (const f of ["manifest.json", "theme.json", "preferences.json"]) {
  JSON.parse(fs.readFileSync(f, "utf8"));
}
'
echo "built dist/zen-ai-tabs.xpi"
