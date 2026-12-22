#!/bin/sh
# Builds Fry Live's macOS driver with Apple's command line tools alone.
#   build.sh <output> [arch ...]     default: this Mac's processor; "arm64 x86_64" for a release
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: build.sh <output> [arch ...]}
shift
[ $# -gt 0 ] || set -- "$(uname -m)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
parts=
for arch in "$@"; do
  xcrun swiftc -swift-version 5 -O -whole-module-optimization -target "$arch-apple-macos14.0" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$here/Info.plist" \
    -o "$tmp/$arch" "$here"/Sources/*.swift
  parts="$parts $tmp/$arch"
done
# shellcheck disable=SC2086
lipo -create $parts -output "$tmp/fry-live-helper"
codesign --force --sign - --identifier dev.fry.live-helper "$tmp/fry-live-helper"
mkdir -p "$(dirname "$out")"
mv -f "$tmp/fry-live-helper" "$out"
