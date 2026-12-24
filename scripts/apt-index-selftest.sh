#!/usr/bin/env bash
# apt-index.sh on small packages with a key made here: apt reads the result
# as a source and refuses it once a byte changed; a wrong or missing key is
# refused. Runs on Debian/Ubuntu with apt-utils and gpg; touches only a
# temporary directory.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
chmod 755 "$t"
newkey() { # NAME: $t/NAME.sec and $t/NAME.asc
  mkdir -m 700 "$t/g"
  GNUPGHOME=$t/g gpg --batch --quiet --passphrase '' --quick-gen-key "$1" ed25519 sign 1d 2>/dev/null
  GNUPGHOME=$t/g gpg --batch --armor --export-secret-keys > "$t/$1.sec"
  GNUPGHOME=$t/g gpg --batch --armor --export > "$t/$1.asc"
  GNUPGHOME=$t/g gpgconf --kill all; rm -rf "$t/g"
}
newkey right; newkey wrong
mkdir "$t/release"
for arch in amd64 arm64; do
  mkdir -p "$t/pkg/DEBIAN"
  printf 'Package: yurt-selftest\nVersion: 1\nArchitecture: %s\nMaintainer: t <t@example.com>\nDescription: t\n' "$arch" > "$t/pkg/DEBIAN/control"
  dpkg-deb --root-owner-group -b "$t/pkg" "$t/release/yurt-$arch.deb" >/dev/null
done
cp "$t/release/yurt-amd64.deb" "$t/release/Yurt-Playground-amd64.deb"
index() { APT_PUBLIC_KEY_FILE=$t/right.asc APT_SIGNING_KEY=$1 "$here/apt-index.sh" "$t/release"; }
refused() { if index "$1" >/dev/null 2>&1; then echo "FAIL: $2 was accepted"; exit 1; fi; echo "ok: $2 is refused"; }
refused "" "no key"
refused "nonsense" "a key that is not one"
refused "$(cat "$t/wrong.sec")" "another key"
index "$(cat "$t/right.sec")"
if grep -rlq 'PRIVATE KEY' "$t/release"; then echo "FAIL: the private key is in the release"; exit 1; fi
if grep -q Yurt-Playground "$t/release/Packages"; then echo "FAIL: the app is in the index"; exit 1; fi

mkdir -p "$t/state/lists/partial" "$t/cache/archives/partial"
echo "deb [signed-by=$t/release/yurt-archive-keyring.asc] file:$t/release ./" > "$t/sources.list"
apt() { apt-get -o Dir::Etc::SourceList="$t/sources.list" -o Dir::Etc::SourceParts=/dev/null \
  -o Dir::State="$t/state" -o Dir::Cache="$t/cache" -o APT::Sandbox::User="$(id -un)" \
  -o APT::Update::Error-Mode=any "$@"; }
apt update -qq
apt install --print-uris -y -qq yurt-selftest | grep -q "yurt-$(dpkg --print-architecture).deb" || { echo "FAIL: apt does not offer the package"; exit 1; }
echo "ok: apt offers this machine's package"
sed -i 's/^Suite: stable/Suite: other/' "$t/release/InRelease"
rm -rf "$t/state/lists"; mkdir -p "$t/state/lists/partial"
if apt update -qq >/dev/null 2>&1; then echo "FAIL: a changed index was accepted"; exit 1; fi
echo "ok: a changed index is refused"
echo PASS
