#!/usr/bin/env bash
# Build inside a Mac checkout with pnpm dependencies installed.
set -euo pipefail

case "${1:-arm64}" in
  arm64) arch=arm64; target=aarch64-apple-darwin; cpu=arm64 ;;
  x64) arch=x64; target=x86_64-apple-darwin; cpu=x86_64 ;;
  *) echo "Use arm64 (Apple Silicon) or x64 (Intel)." >&2; exit 2 ;;
esac
if [[ "$(uname -s)" != Darwin ]]; then
  echo "This script needs macOS with Xcode command line tools." >&2
  exit 1
fi

cd "$(dirname "$0")/.."
root="$(cd ../.. && pwd)"
version="$(node -p "require('./package.json').version")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$root/target}"
# Resolve relative target directories here, before Tauri changes into src-tauri.
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
bundle="$CARGO_TARGET_DIR/$target/release/bundle"
app="$bundle/macos/termium.app"
out="$root/artifacts"
name="termium-$version-macos-$arch"

rustup target add "$target"
# An ad-hoc signature is sufficient for development. Preserve a configured
# Developer ID identity or certificate for a signed distribution build.
if [[ -z "${APPLE_CERTIFICATE:-}" && -z "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  export APPLE_SIGNING_IDENTITY=-
fi
pnpm exec tauri build --ci --target "$target" --bundles app,dmg \
  --config '{"build":{"devUrl":null}}' -- --locked

test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version"
test "$(lipo -archs "$app/Contents/MacOS/termium")" = "$cpu"
codesign --verify --deep --strict --verbose=2 "$app"
images=("$bundle/dmg/termium_${version}_"*.dmg)
if [[ "${#images[@]}" != 1 || ! -f "${images[0]}" ]]; then
  echo "Expected a single termium $version image under $bundle/dmg." >&2
  exit 1
fi
hdiutil verify "${images[0]}"

mkdir -p "$out"
cp "${images[0]}" "$out/$name.dmg"
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/$name.app.zip"
cd "$out"
unzip -tq "$name.app.zip"
shasum -a 256 "$name.dmg" "$name.app.zip" > "$name.sha256"
shasum -a 256 -c "$name.sha256"
