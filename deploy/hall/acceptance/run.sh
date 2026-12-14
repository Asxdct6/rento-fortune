#!/bin/bash
set -eu
umask 077
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
mkdir -p "$tmp/cluster/private"
ln -s "$(cd "$here/../../.." && pwd)" "$tmp/cluster/rento"
ln -s "$(cd "${1:?Path to built texas-holdem}" && pwd)" "$tmp/cluster/holdem"
ln -s "$(cd "${2:?Path to GameClient with npm ci}" && pwd)" "$tmp/gameclient-git"
cp "$here"/reboot-* "$tmp/cluster/"
cd "$tmp/cluster"
echo "Local test output: $tmp"
bash reboot-lab.sh
