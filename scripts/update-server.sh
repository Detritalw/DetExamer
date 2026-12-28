#!/usr/bin/env bash
# DetExam host deployment updater (managed releases/<ver> + current symlink layout).
#
# Usage:
#   sudo DETEXAM_DEPLOY_DIR=/opt/detexam bash scripts/update-server.sh [version]
set -euo pipefail

REPO="Detritalw/DetExamer"
DEPLOY_DIR="${DETEXAM_DEPLOY_DIR:-/opt/detexam}"
VERSION="${1:-latest}"

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in
  Linux) P="linux" ;;
  Darwin) P="darwin" ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac
case "$ARCH" in
  x86_64|amd64) A="x64" ;;
  arm64|aarch64) A="arm64" ;;
  *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
esac
ASSET="detexam-server-${P}-${A}.tar.gz"

if [ "$VERSION" = "latest" ]; then
  API_URL="https://api.github.com/repos/${REPO}/releases/latest"
else
  VERSION="${VERSION#desktop-v}"
  VERSION="${VERSION#v}"
  API_URL="https://api.github.com/repos/${REPO}/releases/tags/desktop-v${VERSION}"
fi

RELEASE_JSON="$(curl -fsSL ${GITHUB_TOKEN:+-H "Authorization: Bearer $GITHUB_TOKEN"} "$API_URL")"
TAG="$(printf '%s' "$RELEASE_JSON" | python3 -c 'import sys,json; print(json.load(sys.stdin)["tag_name"])')"
VERSION="${TAG#desktop-v}"
BASE="https://github.com/${REPO}/releases/download/${TAG}"

RELEASES_DIR="${DEPLOY_DIR}/releases"
TARGET_DIR="${RELEASES_DIR}/${VERSION}"
mkdir -p "$RELEASES_DIR"
TMP_DIR="$(mktemp -d "${RELEASES_DIR}/.dl-${VERSION}-XXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "[detexam-update] Downloading $ASSET for $TAG..."
curl -fL ${GITHUB_TOKEN:+-H "Authorization: Bearer $GITHUB_TOKEN"} -o "$TMP_DIR/$ASSET" "$BASE/$ASSET"
curl -fL ${GITHUB_TOKEN:+-H "Authorization: Bearer $GITHUB_TOKEN"} -o "$TMP_DIR/SHA256SUMS.txt" "$BASE/SHA256SUMS.txt"

cd "$TMP_DIR"
if command -v sha256sum >/dev/null 2>&1; then
  grep " $ASSET\$" SHA256SUMS.txt | sha256sum -c -
else
  shasum -a 256 -c <(grep " $ASSET\$" SHA256SUMS.txt)
fi

rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"
tar -xzf "$ASSET" -C "$TARGET_DIR"

if [ ! -f "$TARGET_DIR/start.mjs" ]; then
  echo "[detexam-update] Invalid package (missing start.mjs)" >&2
  exit 1
fi

PREV="$(readlink -f "${DEPLOY_DIR}/current" 2>/dev/null || true)"
ln -sfn "releases/${VERSION}" "${DEPLOY_DIR}/current.tmp"
mv -Tf "${DEPLOY_DIR}/current.tmp" "${DEPLOY_DIR}/current" 2>/dev/null || {
  rm -f "${DEPLOY_DIR}/current"
  ln -s "releases/${VERSION}" "${DEPLOY_DIR}/current"
}

if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files detexam.service >/dev/null 2>&1; then
  systemctl restart detexam.service
  sleep 2
  if ! systemctl is-active --quiet detexam.service; then
    echo "[detexam-update] New version failed health start; rolling back..." >&2
    if [ -n "$PREV" ] && [ -d "$PREV" ]; then
      rm -f "${DEPLOY_DIR}/current"
      ln -s "releases/$(basename "$PREV")" "${DEPLOY_DIR}/current"
      systemctl restart detexam.service
    fi
    exit 1
  fi
else
  echo "[detexam-update] Updated current -> releases/${VERSION}. Restart your service manager (pm2/systemd) to apply."
fi
echo "[detexam-update] Done: ${TAG}"
