#!/usr/bin/env bash
# render-diagrams.sh — batch-convert all .mmd files in this dir + parent to PNG.
#
# Usage:
#   ./diagrams/render-diagrams.sh          # render all to PNG
#   ./diagrams/render-diagrams.sh svg      # render all to SVG (preferred for print)
#
# Prereq: npx (shipped with npm). First run downloads @mermaid-js/mermaid-cli.

set -euo pipefail

FORMAT="${1:-png}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

shopt -s nullglob
MMD_FILES=("$SCRIPT_DIR"/*.mmd "$SCRIPT_DIR"/../*.mmd)

echo "Rendering ${#MMD_FILES[@]} diagrams as .$FORMAT ..."
echo "---"

for f in "${MMD_FILES[@]}"; do
  abs="$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"
  out="${abs%.mmd}.$FORMAT"
  echo "[render] $(basename "$f") → $(basename "$out")"
  npx -y -p @mermaid-js/mermaid-cli mmdc \
    -i "$abs" \
    -o "$out" \
    -w 1600 -H 1200 \
    -b transparent \
    -t default || echo "  ⚠ failed: $f"
done

echo "---"
echo "Done. Files in: $SCRIPT_DIR/ and $SCRIPT_DIR/../"
