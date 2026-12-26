#!/bin/zsh
# Usage: tools/tshot.sh <out.png> "<query>" [W,H]
# Renders themes/index.html?<query> in headless Chrome (motion reduced so overlays are settled).
ROOT="${0:A:h:h}"
OUT="$1"; Q="${2:-}"; SIZE="${3:-1440,900}"
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu-sandbox --hide-scrollbars --force-device-scale-factor=1 \
  --window-size="$SIZE" --virtual-time-budget=2500 --allow-file-access-from-files \
  --screenshot="$OUT" "file://$ROOT/themes/index.html?motion=reduce&$Q" >/dev/null 2>&1
echo "$OUT"
