#!/bin/sh
# Checks the one-line install the way a new user meets it (Phase 9 §7): an empty home, a new
# shell, and no Node.js. Used by CI on each system: check-install.sh <fry.tar.gz>
set -eu
tarball=${1:?usage: check-install.sh <fry.tar.gz>}
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
mkdir "$work/home" "$work/project"
case "$(uname -s)" in Darwin) shell=/bin/zsh ;; *) shell=/bin/bash ;; esac
# The system's own folders only, where neither GitHub's Macs nor a new computer have Node.js.
clean() { env -i HOME="$work/home" SHELL="$shell" PATH=/usr/bin:/bin:/usr/sbin:/sbin TERM=dumb LANG=en_US.UTF-8 "$@"; }
own=own
clean sh -c 'command -v node' >/dev/null 2>&1 || own=

start=$(date +%s)
clean FRY_TARBALL="$tarball" FRY_NODE="$own" sh -s < "$here/install.sh"
echo "installed in $(($(date +%s) - start)) s"

cd "$work/project"
echo "needle" > hay.txt
# A new terminal finds it.
clean "$shell" -ic 'fry --version'
clean "$shell" -ic 'fry -p -m demo hello'
clean "$shell" -ic 'fry doctor' || true
rg=$(find "$work/home/.local/share/fry/app/current/" -path "*ripgrep-$(uname -s | tr 'A-Z' 'a-z')-*" -name rg -type f | while read -r f; do "$f" --version >/dev/null 2>&1 && echo "$f"; done | head -n 1)
[ -n "$rg" ] && "$rg" -l needle . | grep -q hay.txt || { echo "ripgrep does not run here"; exit 1; }
clean sh -s -- --uninstall < "$here/install.sh"
[ ! -e "$work/home/.local/bin/fry" ] || { echo "the command is still there"; exit 1; }
echo "ok"
