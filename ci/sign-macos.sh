#!/usr/bin/env bash
# Run only on a fresh macOS release runner, after dependency installation.
set -euo pipefail
: "${CODESIGN_P12_BASE64:?Missing signing certificate}"
: "${CODESIGN_P12_PASSWORD:?Missing certificate password}"
: "${RUNNER_TEMP:?Missing runner temporary directory}"
umask 077
dir=$(mktemp -d "$RUNNER_TEMP/openrelife.XXXXXXXX")
export CODESIGN_KEYCHAIN="$dir/build.keychain-db"
CODESIGN_KEYCHAIN_PW=$(openssl rand -hex 32)
export CODESIGN_KEYCHAIN_PW
cleanup() {
  security delete-keychain "$CODESIGN_KEYCHAIN" || true
  rm -f "$dir/cert.p12"
}
trap cleanup EXIT
printf '%s' "$CODESIGN_P12_BASE64" | base64 -D > "$dir/cert.p12"
security create-keychain -p "$CODESIGN_KEYCHAIN_PW" "$CODESIGN_KEYCHAIN"
security set-keychain-settings "$CODESIGN_KEYCHAIN"
security unlock-keychain -p "$CODESIGN_KEYCHAIN_PW" "$CODESIGN_KEYCHAIN"
security import "$dir/cert.p12" -k "$CODESIGN_KEYCHAIN" -P "$CODESIGN_P12_PASSWORD" -T /usr/bin/codesign
unset CODESIGN_P12_BASE64 CODESIGN_P12_PASSWORD
rm -f "$dir/cert.p12"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$CODESIGN_KEYCHAIN_PW" "$CODESIGN_KEYCHAIN"
security list-keychains -d user -s "$CODESIGN_KEYCHAIN" "$HOME/Library/Keychains/login.keychain-db"

cd electron-app
./node_modules/.bin/electron-builder --mac dmg --arm64 --x64 --publish never
for arch in arm64 x64; do
  folder=dist/mac
  if [[ "$arch" == arm64 ]]; then folder=dist/mac-arm64; fi
  app="$folder/OpenReLife.app"
  codesign --verify --strict --deep "$app"
  codesign -dv --verbose=4 "$app" 2>&1 | grep -Fx 'Authority=porech'
  codesign -d --requirements - "$app" 2>&1 | grep -Fi 'certificate leaf = H"346c61350800ffbb42012ae0ff140d26a0e71fad"'
  test -x "$app/Contents/Resources/runtime/darwin-$arch/uv"
  test -s "$app/Contents/Resources/uv.lock"
done
for dmg in dist/*.dmg; do hdiutil verify "$dmg"; done
