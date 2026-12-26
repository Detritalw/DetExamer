#!/bin/zsh
# Usage: tools/shot.sh <demo-dir-name> <out.png> [query] [WxH]
# Renders demos/<demo>/index.html?<query> in headless Chrome.
ROOT="${0:A:h:h}"
DEMO="$1"; OUT="$2"; Q="${3:-}"; SIZE="${4:-1440,900}"
CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$CH" --headless=new --disable-gpu-sandbox --hide-scrollbars --force-device-scale-factor=1 \
  --window-size="$SIZE" --virtual-time-budget=2500 --allow-file-access-from-files \
  --screenshot="$OUT" "file://$ROOT/demos/$DEMO/index.html?hud=1&$Q" >/dev/null 2>&1
echo "$OUT"
