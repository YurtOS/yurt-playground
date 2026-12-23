#!/bin/sh
# Runs in the guest, as `sh python-set.sh SPEC...`: replaces the image's Python
# packages with the given releases from the public package repository, such as
# python@3.14.7-yurt_7 numpy@2.5.0-yurt_7. `pkg` cannot upgrade in place yet, so
# the old ones are removed first, dependents before what they need.
set -eu
tries=0
until sudo pkg update; do
  tries=$((tries + 1))
  [ "$tries" -lt 5 ] || exit 1
  sleep 5
done
for old in jupyter-kernel pyzmq numpy setuptools python; do
  if sudo pkg list | grep -q "^$old "; then sudo pkg remove "$old"; fi
done
sudo pkg install "$@"
for spec in "$@"; do
  sudo pkg list | awk '{ print $1 "@" $2 }' | grep -qxF "$spec" || { echo "$spec is not installed" >&2; exit 1; }
done
