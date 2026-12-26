#!/bin/zsh
# Regenerates hub thumbnails into demos/_gallery/.
# Usage: tools/gallery.sh            (all)
#        tools/gallery.sh 01-liquid  (one direction)
ROOT="${0:A:h:h}"
OUT="$ROOT/demos/_gallery"
CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
mkdir -p "$OUT"
ONLY="$1"

shoot() { # name url size
  local name="$1" url="$2" size="${3:-1440,900}"
  "$CH" --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size="$size" \
    --virtual-time-budget=3000 --allow-file-access-from-files --screenshot="$OUT/$name.png" "$url" >/dev/null 2>&1
}
thumb() { # name: downscale to 1200px wide JPEG for the hub
  sips -s format jpeg -s formatOptions 82 --resampleWidth 1200 "$OUT/$1.png" --out "$OUT/$1.jpg" >/dev/null && rm "$OUT/$1.png"
}
lab() { # name base-dir query: crop the desktop frame out of the lab page
  shoot "$1" "file://$ROOT/$2/index.html?$3" 1600,1120
  sips -c 735 1480 --cropOffset 350 60 "$OUT/$1.png" >/dev/null
  thumb "$1"
}
demo() { # name dir query
  shoot "$1" "file://$ROOT/demos/$2/index.html?hud=0&motion=reduce&$3"
  thumb "$1"
}

if [[ -z "$ONLY" || "$ONLY" == "00-refined" ]]; then
  lab original-light original/Blora-Design-Reference "theme=light&palette=ice&glass=on"
  lab original-dark original/Blora-Design-Reference "theme=dark&palette=ice&glass=on"
  lab 00-light demos/00-refined "theme=light&palette=ice&glass=on"
  lab 00-dark demos/00-refined "theme=dark&palette=ice&glass=on"
fi
if [[ -z "$ONLY" || "$ONLY" == "01-liquid" ]]; then
  demo 01-light 01-liquid "theme=light&palette=ice"
  demo 01-dark 01-liquid "theme=dark&palette=iris&scene=files&menu=1"
fi
if [[ -z "$ONLY" || "$ONLY" == "02-depth" ]]; then
  demo 02-light 02-depth "theme=light&palette=iris&focus=main"
  demo 02-dark 02-depth "theme=dark&palette=ice"
fi
if [[ -z "$ONLY" || "$ONLY" == "03-vellum" ]]; then
  demo 03-light 03-vellum "theme=light&palette=sand"
  demo 03-dark 03-vellum "theme=dark&palette=sage&scene=files"
fi
if [[ -z "$ONLY" || "$ONLY" == "04-instrument" ]]; then
  demo 04-light 04-instrument "theme=light&palette=rose&scene=settings"
  demo 04-dark 04-instrument "theme=dark&palette=sand&scene=files&menu=1"
fi
theme() { # name query — themes/index.html
  shoot "$1" "file://$ROOT/themes/index.html?hud=0&motion=reduce&$2"
  thumb "$1"
}
if [[ -z "$ONLY" || "$ONLY" == "themes" ]]; then
  theme t-basic-light "skin=basic&theme=light&palette=mineral"
  theme t-basic-dark "skin=basic&theme=dark&palette=sand&scene=files"
  theme t-liquid-light "skin=liquid&theme=light&palette=mineral"
  theme t-liquid-dark "skin=liquid&theme=dark&palette=iris&scene=files&menu=1"
  theme t-paper-light "skin=paper&theme=light&palette=rose"
  theme t-paper-dark "skin=paper&theme=dark&palette=sage&scene=files"
  theme t-instrument-light "skin=instrument&theme=light&palette=rose&scene=settings"
  theme t-instrument-dark "skin=instrument&theme=dark&palette=sand&scene=files&menu=1"
  shoot t-icons "file://$ROOT/themes/icons.html" 1440,2300
  sips -c 900 1376 --cropOffset 960 32 "$OUT/t-icons.png" >/dev/null
  sips -s format jpeg -s formatOptions 86 "$OUT/t-icons.png" --out "$OUT/t-icons.jpg" >/dev/null && rm "$OUT/t-icons.png"
fi
ls -la "$OUT"
