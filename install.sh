#!/bin/sh
# Install Fry from a GitHub release (Phase 6 §7). No sudo; everything goes under $FRY_PREFIX.
#
#   curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
#
# Environment:
#   FRY_VERSION   a version such as 0.1.0 (default: the latest release)
#   FRY_PREFIX    where to install (default: ~/.local): the app goes in $FRY_PREFIX/share/fry/app,
#                 the command in $FRY_PREFIX/bin/fry
#   FRY_TARBALL   a local fry-*.tar.gz to install instead of downloading (offline installs, tests)
#   FRY_REPO      the GitHub repository (default: shashank-jain1/fry)
set -eu

REPO="${FRY_REPO:-shashank-jain1/fry}"
PREFIX="${FRY_PREFIX:-$HOME/.local}"
APP="$PREFIX/share/fry/app"
BIN="$PREFIX/bin"

say() { printf '%s\n' "$*"; }
die() { printf 'fry install: %s\n' "$*" >&2; exit 1; }

# Node 24.11 or newer: Fry needs node:sqlite. The installer does not install Node itself.
command -v node >/dev/null 2>&1 || die "Node.js 24.11 or newer is needed and was not found. Install it from https://nodejs.org (or with nvm, fnm or your package manager), then run this again."
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>24||(a===24&&b>=11)?0:1)' \
  || die "Fry needs Node.js 24.11 or newer; this is $(node --version). Upgrade it, then run this again."

tmp=$(mktemp -d "${TMPDIR:-/tmp}/fry-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

if [ -n "${FRY_TARBALL:-}" ]; then
  [ -f "$FRY_TARBALL" ] || die "FRY_TARBALL=$FRY_TARBALL is not a file."
  cp "$FRY_TARBALL" "$tmp/fry.tar.gz"
  sums="$(dirname "$FRY_TARBALL")/SHA256SUMS"
  if [ -f "$sums" ]; then
    want=$(grep " $(basename "$FRY_TARBALL")\$" "$sums" | cut -d' ' -f1)
    [ -n "$want" ] || die "$(basename "$FRY_TARBALL") is not listed in $sums."
  else
    want=""
    say "No SHA256SUMS next to $FRY_TARBALL: installing it without a checksum."
  fi
else
  command -v curl >/dev/null 2>&1 || die "curl is needed to download Fry."
  if [ -n "${FRY_VERSION:-}" ]; then base="https://github.com/$REPO/releases/download/v$FRY_VERSION"; file="fry-$FRY_VERSION.tar.gz"
  else base="https://github.com/$REPO/releases/latest/download"; file="fry.tar.gz"; fi
  say "Downloading $base/$file"
  curl -fsSL "$base/$file" -o "$tmp/fry.tar.gz" || die "Could not download $base/$file."
  curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS" || die "Could not download the checksums."
  want=$(grep " $file\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)
  [ -n "$want" ] || die "$file is not listed in SHA256SUMS."
fi

if [ -n "$want" ]; then
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/fry.tar.gz" | cut -d' ' -f1)
  else got=$(shasum -a 256 "$tmp/fry.tar.gz" | cut -d' ' -f1); fi
  [ "$got" = "$want" ] || die "Checksum mismatch: expected $want, got $got. Nothing was installed."
fi

mkdir -p "$tmp/x"
tar -xzf "$tmp/fry.tar.gz" -C "$tmp/x"
dir=$(find "$tmp/x" -mindepth 1 -maxdepth 1 -type d -name 'fry-*' | head -n 1)
[ -n "$dir" ] && [ -f "$dir/RELEASE.json" ] || die "The tarball does not look like a Fry release."
version=$(node -p "require('$dir/RELEASE.json').version")

mkdir -p "$APP" "$BIN"
rm -rf "$APP/$version.new"
mv "$dir" "$APP/$version.new"
previous=""
[ -L "$APP/current" ] && previous=$(basename "$(readlink "$APP/current")")
printf '{ "version": "%s", "prefix": "%s", "repo": "%s", "previous": "%s", "installedAt": "%s" }\n' \
  "$version" "$PREFIX" "$REPO" "$previous" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$APP/$version.new/.fry-install.json"
rm -rf "$APP/$version"
mv "$APP/$version.new" "$APP/$version"
ln -sfn "$version" "$APP/current"
chmod +x "$APP/$version/dist/main.js"
ln -sfn "$APP/current/dist/main.js" "$BIN/fry"

say "Installed Fry $version in $APP/$version."
case ":$PATH:" in
  *":$BIN:"*) say "Run: fry" ;;
  *) say "Add $BIN to your PATH, e.g. echo 'export PATH=\"$BIN:\$PATH\"' >> ~/.profile, then run: fry" ;;
esac
