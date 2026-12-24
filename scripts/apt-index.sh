#!/usr/bin/env bash
# apt-index.sh DIR — make DIR, the files of a desktop release, an apt source:
# Packages (the yurt-*.deb command line) and InRelease, signed, beside them.
# Not the app, Yurt-Playground-*.deb: its version never changes, so apt would
# not see a new one.
# The release is then what this line in sources.list.d names:
#
#   deb [signed-by=/usr/share/keyrings/yurt-archive-keyring.asc] https://github.com/YurtOS/yurt-playground/releases/latest/download/ ./
#
# Env: APT_SIGNING_KEY, the armored private key of apt/yurt-archive-keyring.asc.
# Any other key is refused: users have that public key installed. Needs
# apt-ftparchive (apt-utils) and gpg.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
public=${APT_PUBLIC_KEY_FILE:-$root/apt/yurt-archive-keyring.asc}
dir=${1:?usage: apt-index.sh DIR}
fail() { echo "::error::apt-index: $*" >&2; exit 1; }
[ -s "$public" ] || fail "no public key at $public"
[ -n "${APT_SIGNING_KEY:-}" ] || fail "APT_SIGNING_KEY is empty"

GNUPGHOME=$(mktemp -d); export GNUPGHOME
trap 'gpgconf --kill all 2>/dev/null || true; rm -rf "$GNUPGHOME"' EXIT
fingerprint() { awk -F: '$1 == "fpr" { print $10; exit }'; }
want=$(gpg --batch --show-keys --with-colons "$public" | fingerprint)
gpg --batch --quiet --import <<<"$APT_SIGNING_KEY" || fail "APT_SIGNING_KEY is not a key"
unset APT_SIGNING_KEY
got=$(gpg --batch --list-secret-keys --with-colons | fingerprint)
[ -n "$want" ] && [ "$got" = "$want" ] || fail "APT_SIGNING_KEY is ${got:-no private key}, not $public's ${want:-(none)}"

cd "$dir"
rm -f Packages Release InRelease
for deb in yurt-*.deb; do
  [ -e "$deb" ] || fail "no yurt-*.deb in $dir"
  apt-ftparchive packages "./$deb"
done > Packages
for deb in yurt-*.deb; do
  grep -qxF "Filename: ./$deb" Packages || fail "$deb is not in Packages"
done
# Written outside DIR first: Release lists the files it finds there.
index=$(mktemp -d "$GNUPGHOME/index.XXXXXX")
cp Packages "$index/"
apt-ftparchive -o APT::FTPArchive::Release::Origin=YurtOS \
  -o APT::FTPArchive::Release::Label=Yurt \
  -o APT::FTPArchive::Release::Suite=stable \
  -o "APT::FTPArchive::Release::Architectures=amd64 arm64" \
  release "$index" > Release
gpg --batch --yes --local-user "$want" --clearsign --output InRelease Release
gpg --batch --verify InRelease 2>/dev/null || fail "InRelease does not verify"
rm Release # InRelease holds it, signed.
cp "$public" yurt-archive-keyring.asc
echo "apt source: $(grep -c '^Package:' Packages) packages, signed by $want"
