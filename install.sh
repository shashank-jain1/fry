#!/bin/sh
# Install Fry with one command (Phase 9 §7). No sudo, and nothing needed beforehand: without a
# recent Node.js it brings its own, kept in Fry's folder and used by Fry alone.
#
#   curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
#
# To remove it again (settings and sessions stay):
#
#   curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh -s -- --uninstall
#
# Environment:
#   FRY_VERSION          a version such as 0.1.0 (default: the latest release)
#   FRY_PREFIX           where to install (default: ~/.local): the app goes in
#                        $FRY_PREFIX/share/fry/app, the command in $FRY_PREFIX/bin/fry
#   FRY_NO_MODIFY_PATH   set to 1 to leave your shell's settings alone
#   FRY_NODE             "own" to use Fry's own Node.js even when a recent one is installed
#   FRY_TARBALL          a local fry-*.tar.gz to install instead of downloading (offline, tests)
#   FRY_REPO             the GitHub repository (default: shashank-jain1/fry)
#   FRY_NODE_MIRROR      where Node.js comes from (default: https://nodejs.org/dist)
set -eu

# Everything is in functions, and the last line starts it: a download cut short does nothing.
# Removals name their folder as ${VAR:?}, so an empty variable stops the script.

NODE_MAJOR=24
NODE_MINOR=11
MARK="# Added by the Fry installer"

say() { printf '%s\n' "$*"; }
die() { printf 'fry install: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# A slow line must not look like a freeze, and a dead one must not wait for ever: big files show
# their progress, no answer in 15 s or no data for 30 s ends the attempt, and the next one goes on
# from where the last one stopped.
fetch() { # url, file, "big" to show progress
  if have curl; then
    look=-sS
    [ "${3:-}" = big ] && [ -t 2 ] && look=--progress-bar
    attempt=1
    while :; do
      code=0
      curl -fL "$look" --connect-timeout 15 --speed-limit 1000 --speed-time 30 --retry 2 -C - "$1" -o "$2" </dev/null || code=$?
      case "$code" in
        0) return 0 ;;
        # Not there, or the disk is full: trying again does not help.
        22 | 23 | 37) return 1 ;;
        # The server cannot go on in the middle of a file.
        33 | 36) rm -f "${2:?}" ;;
      esac
      attempt=$((attempt + 1))
      [ "$attempt" -le 4 ] || return 1
      say "The connection stopped. Trying again ($attempt of 4)"
      sleep 2
    done
  elif have wget; then
    if [ "${3:-}" = big ] && [ -t 2 ]; then wget -T 30 -t 4 -c "$1" -O "$2" </dev/null
    else wget -q -T 30 -t 4 "$1" -O "$2" </dev/null; fi
  else die "curl or wget is needed to download Fry."; fi
}

sha256() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
  elif have shasum; then shasum -a 256 "$1" | cut -d' ' -f1
  elif have openssl; then openssl dgst -sha256 "$1" | sed 's/^.* //'
  else die "sha256sum, shasum or openssl is needed to check the download."; fi
}

check() { # file, checksum list, name in the list
  want=$(awk -v f="$3" '$2 == f || $2 == "*" f { print $1; exit }' "$2")
  [ -n "$want" ] || die "$3 is not listed in the published checksums."
  got=$(sha256 "$1")
  [ "$got" = "$want" ] || die "Checksum mismatch for $3: expected $want, got $got. Nothing was installed."
}

recent() { # is this Node.js new enough? Fry needs node:sqlite
  "$1" -e "const [a,b]=process.versions.node.split('.').map(Number); process.exit(a>$NODE_MAJOR||(a===$NODE_MAJOR&&b>=$NODE_MINOR)?0:1)" </dev/null >/dev/null 2>&1
}

quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin)
      os=darwin
      # A terminal running under Rosetta says x86_64 on an Apple silicon Mac.
      if [ "$arch" = x86_64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi ;;
    Linux) os=linux ;;
    MINGW* | MSYS* | CYGWIN*) die "On Windows, run this in PowerShell instead: irm https://raw.githubusercontent.com/$REPO/main/install.ps1 | iex" ;;
    *) die "Fry runs on macOS and Linux; this is $os." ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) die "Fry has no build for this processor ($arch). With Node.js $NODE_MAJOR.$NODE_MINOR or newer installed, run this again." ;;
  esac
}

own_node() { # put Node.js in Fry's folder; sets NODE
  platform
  if [ "$os" = linux ] && { [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then
    die "Node.js publishes no build for this Linux (musl). Install Node.js $NODE_MAJOR.$NODE_MINOR or newer with its package manager (on Alpine: apk add nodejs), then run this again."
  fi
  mirror="${FRY_NODE_MIRROR:-https://nodejs.org/dist}/latest-v$NODE_MAJOR.x"
  fetch "$mirror/SHASUMS256.txt" "$tmp/node.sums" || die "Could not reach $mirror."
  file=
  # The .xz is half the size. Every Mac unpacks it; on Linux tar needs xz for it.
  if [ "$os" = darwin ] || have xz; then file=$(awk -v s="-$os-$arch.tar.xz" 'index($2, s) { print $2; exit }' "$tmp/node.sums"); fi
  [ -n "$file" ] || file=$(awk -v s="-$os-$arch.tar.gz" 'index($2, s) { print $2; exit }' "$tmp/node.sums")
  [ -n "$file" ] || die "Node.js has no build for $os $arch."
  name=${file%.tar.?z}
  if [ ! -x "$APP/node/$name/bin/node" ]; then
    say "Downloading Node.js ($name), for Fry's own use"
    fetch "$mirror/$file" "$tmp/$file" big || die "Could not download $mirror/$file."
    check "$tmp/$file" "$tmp/node.sums" "$file"
    mkdir -p "$tmp/node"
    say "Unpacking it"
    tar -xf "$tmp/$file" -C "$tmp/node"
    # Headers and manuals are not needed to run anything.
    rm -rf "${tmp:?}/node/${name:?}/include" "${tmp:?}/node/${name:?}/share"
    recent "$tmp/node/$name/bin/node" || die "The downloaded Node.js does not run here. It needs macOS 13.5 or later, or Linux with glibc 2.28 or later."
    mkdir -p "$APP/node"
    rm -rf "${APP:?}/node/${name:?}"
    mv "$tmp/node/$name" "$APP/node/$name"
  fi
  ln -sfn "$name" "$APP/node/current"
  NODE="$APP/node/current/bin/node"
}

is_ours() { # is this command file one an installer wrote?
  if [ -L "$1" ]; then
    case "$(readlink "$1")" in "$APP"/*) return 0 ;; *) return 1 ;; esac
  fi
  grep -q "^# Fry's launcher" "$1" 2>/dev/null
}

launcher() {
  if { [ -e "$BIN/fry" ] || [ -L "$BIN/fry" ]; } && ! is_ours "$BIN/fry"; then
    say "Replacing $BIN/fry, which was not put there by this installer. The old one is now $BIN/fry.old."
    mv -f "$BIN/fry" "$BIN/fry.old"
  fi
  system=$NODE
  [ "$NODE" = "$APP/node/current/bin/node" ] && system=
  {
    say '#!/bin/sh'
    say "# Fry's launcher, written by install.sh. It names its Node.js, so a project that uses an"
    say "# older one does not get in the way."
    say "app=$(quote "$APP")"
    say "system=$(quote "$system")"
    # shellcheck disable=SC2016
    say 'for node in "$system" "$app/node/current/bin/node"; do
  [ -n "$node" ] && [ -x "$node" ] && exec "$node" "$app/current/dist/main.js" "$@"
done
if command -v node >/dev/null 2>&1; then exec node "$app/current/dist/main.js" "$@"; fi
echo "fry: the Node.js it was installed with is gone. Run the install command again." >&2
exit 1'
  } > "$tmp/fry"
  chmod 755 "$tmp/fry"
  # Moved into place, never written through a link an older installer left.
  mv -f "$tmp/fry" "$BIN/fry"
}

rc_files() { # the settings files of the user's shell
  case "$(basename "${SHELL:-sh}")" in
    zsh) say "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      say "$HOME/.bashrc"
      # Terminals on a Mac open login shells, which read only this one.
      if [ "$(uname -s)" = Darwin ]; then say "$HOME/.bash_profile"; fi ;;
    fish) say "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/fry.fish" ;;
    *) say "$HOME/.profile" ;;
  esac
}

on_path() {
  case ":$PATH:" in *":$BIN:"*) return 0 ;; *) return 1 ;; esac
}

add_path() {
  on_path && { say "Run: fry"; return; }
  shown=$(printf '%s' "$BIN" | sed "s|^$HOME/|\$HOME/|")
  line="export PATH=\"$shown:\$PATH\""
  [ "$(basename "${SHELL:-sh}")" = fish ] && line="fish_add_path \"$shown\""
  if [ "${FRY_NO_MODIFY_PATH:-}" = 1 ]; then
    say "$BIN is not on your PATH. Add it with: $line"
    say "Then run: fry"
    return
  fi
  rc_files | while IFS= read -r f; do
    grep -qF "$MARK" "$f" 2>/dev/null && continue
    mkdir -p "$(dirname "$f")"
    printf '\n%s\n%s\n' "$MARK" "$line" >> "$f" && say "Added $BIN to your PATH in $f."
  done
  say "Open a new terminal and run: fry"
  say "Or in this one: $line && fry"
}

uninstall() {
  [ -d "$APP" ] || [ -e "$BIN/fry" ] || { say "Fry is not installed in $PREFIX."; return; }
  if { [ -e "$BIN/fry" ] || [ -L "$BIN/fry" ]; } && is_ours "$BIN/fry"; then rm -f "${BIN:?}/fry"; fi
  # The app and its Node.js only: sessions are in the folder above, and stay.
  rm -rf "${PREFIX:?}/share/fry/app"
  rc_files | while IFS= read -r f; do
    grep -qF "$MARK" "$f" 2>/dev/null || continue
    awk -v m="$MARK" '$0 == m { skip = 1; next } skip { skip = 0; next } { print }' "$f" > "$tmp/rc"
    # Written through, so a settings file that is a link stays one.
    cat "$tmp/rc" > "$f"
  done
  say "Fry is removed. Your settings (${XDG_CONFIG_HOME:-$HOME/.config}/fry) and sessions (${XDG_DATA_HOME:-$HOME/.local/share}/fry) are still there."
}

main() {
  REPO="${FRY_REPO:-shashank-jain1/fry}"
  [ -n "${HOME:-}" ] || die "HOME is not set."
  PREFIX="${FRY_PREFIX:-$HOME/.local}"
  APP="$PREFIX/share/fry/app"
  BIN="$PREFIX/bin"
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/fry-install.XXXXXX")
  trap 'rm -rf "${tmp:?}"' EXIT
  trap 'exit 130' INT TERM

  case "${1:-}" in
    --uninstall) uninstall; return ;;
    "") ;;
    *) die "Unknown option $1. The only one is --uninstall." ;;
  esac
  have tar || die "tar is needed to unpack Fry."

  if [ -n "${FRY_TARBALL:-}" ]; then
    [ -f "$FRY_TARBALL" ] || die "FRY_TARBALL=$FRY_TARBALL is not a file."
    cp "$FRY_TARBALL" "$tmp/fry.tar.gz"
    sums="$(dirname "$FRY_TARBALL")/SHA256SUMS"
    if [ -f "$sums" ]; then check "$tmp/fry.tar.gz" "$sums" "$(basename "$FRY_TARBALL")"
    else say "No SHA256SUMS next to $FRY_TARBALL: installing it without a checksum."; fi
  else
    if [ -n "${FRY_VERSION:-}" ]; then base="https://github.com/$REPO/releases/download/v${FRY_VERSION#v}"; file="fry-${FRY_VERSION#v}.tar.gz"
    else base="https://github.com/$REPO/releases/latest/download"; file="fry.tar.gz"; fi
    say "Downloading Fry from $base/$file (about 30 MB)"
    fetch "$base/$file" "$tmp/fry.tar.gz" big || die "Could not download $base/$file."
    fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || die "Could not download the checksums."
    check "$tmp/fry.tar.gz" "$tmp/SHA256SUMS" "$file"
  fi
  say "Unpacking it"
  mkdir -p "$tmp/x"
  tar -xzf "$tmp/fry.tar.gz" -C "$tmp/x"
  dir=$(find "$tmp/x" -mindepth 1 -maxdepth 1 -type d -name 'fry-*' | head -n 1)
  { [ -n "$dir" ] && [ -f "$dir/RELEASE.json" ]; } || die "The tarball does not look like a Fry release."

  NODE=
  if [ "${FRY_NODE:-}" != own ] && have node && recent "$(command -v node)"; then
    # The program itself, not a version manager's stand-in for it.
    NODE=$(node -p process.execPath)
  else own_node; fi
  version=$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$dir/RELEASE.json")
  [ -n "$version" ] || die "The tarball does not say which version it is."

  mkdir -p "$APP" "$BIN"
  previous=""
  [ -L "$APP/current" ] && previous=$(basename "$(readlink "$APP/current")")
  [ "$previous" = "$version" ] && previous=""
  "$NODE" -e 'const [f, version, prefix, repo, previous] = process.argv.slice(1); require("fs").writeFileSync(f, JSON.stringify({ version, prefix, repo, ...(previous ? { previous } : {}), installedAt: new Date().toISOString() }) + "\n")' \
    "$dir/.fry-install.json" "$version" "$PREFIX" "$REPO" "$previous"
  rm -rf "${APP:?}/${version:?}.new"
  mv "$dir" "$APP/$version.new"
  rm -rf "${APP:?}/${version:?}"
  mv "$APP/$version.new" "$APP/$version"
  ln -sfn "$version" "$APP/current"
  launcher
  say "Starting it once (the first start can take a few seconds)"
  "$BIN/fry" --version </dev/null >/dev/null 2>&1 || die "Fry was installed in $APP/$version but did not start. Run $BIN/fry --version to see why."

  say "Installed Fry $version in $APP/$version."
  add_path
}

main "$@"
