#!/bin/sh
# Renders the Orca listing screenshots (packages/orca-plugin/images/screenshot-*.png, 1600x1000)
# from the panel captures in docs/assets/screenshots/orca-panel-*.png, which are cut from
# `orca plugin shot <key> --window` (the panel column only: never the project sidebar).
# Needs ImageMagick 7 with librsvg and the Inter and JetBrains Mono fonts.
# Usage: scripts/orca-screenshots.sh
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
src="$root/docs/assets/screenshots"
out="$root/packages/orca-plugin/images"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/local-decider-orca-shots.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

SANS="Inter, 'Noto Sans', 'Segoe UI', sans-serif"
SCALE=150%

# frame <name> <title> <line1> <line2> <line3>: the branded background, the text column and a
# card that the panel capture is laid on.
frame() {
    cat > "$tmp/$1.svg" <<EOF
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" width="1600" height="1000">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#10201b"/><stop offset="1" stop-color="#080e0c"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.72" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#2fbf7f" stop-opacity=".20"/><stop offset="1" stop-color="#2fbf7f" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M40 0H0V40" fill="none" stroke="#7cf2c0" stroke-opacity=".05" stroke-width="1"/>
    </pattern>
  </defs>
  <rect width="1600" height="1000" fill="url(#bg)"/>
  <rect width="1600" height="1000" fill="url(#grid)"/>
  <rect width="1600" height="1000" fill="url(#glow)"/>
  <g font-family="$SANS">
    <text x="110" y="150" fill="#7cf2c0" font-size="26" font-weight="600" letter-spacing="2">LOCAL-DECIDER FOR ORCA</text>
    <text x="110" y="250" fill="#eafff5" font-size="60" font-weight="700" letter-spacing="-1">$2</text>
    <text x="110" y="360" fill="#9fb8ae" font-size="32">$3</text>
    <text x="110" y="410" fill="#9fb8ae" font-size="32">$4</text>
    <text x="110" y="460" fill="#9fb8ae" font-size="32">$5</text>
  </g>
  <rect x="${6}" y="${7}" width="${8}" height="${9}" rx="22" fill="#000" stroke="#2fbf7f" stroke-opacity=".35" stroke-width="2"/>
</svg>
EOF
}

# shot <name> <capture> <title> <line1> <line2> <line3>
shot() {
    magick "$src/$2" -filter Lanczos -resize "$SCALE" "$tmp/$1.png"
    w=$(magick identify -format %w "$tmp/$1.png")
    h=$(magick identify -format %h "$tmp/$1.png")
    x=$((1490 - w))
    y=$(((1000 - h) / 2))
    frame "$1" "$3" "$4" "$5" "$6" $((x - 20)) $((y - 20)) $((w + 40)) $((h + 40))
    magick "$tmp/$1.svg" "$tmp/$1.png" -geometry "+$x+$y" -composite -strip "$out/$1.png"
}

shot screenshot-gateway orca-panel-gateway.png \
    'The gateway, in the sidebar' \
    'Health, engine, model and latency of the' \
    'local decision model, with Load and Unload' \
    'buttons. Nothing leaves your machine.'
shot screenshot-command-risk orca-panel-command-risk.png \
    'Shadow first, then act' \
    'Record what the model would refuse, then' \
    'switch command-risk to act in one click.' \
    'It asks or refuses; it never approves.'
shot screenshot-routing orca-panel-plugin.png \
    'Routing and end of turn' \
    'Start each new agent on the model tier its' \
    'prompt needs, and get a notification when a' \
    'turn is stuck, failed or waits for you.'
