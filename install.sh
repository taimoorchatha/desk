#!/bin/sh
# Installs desk for this computer into ~/.local/bin, after checking the
# download against the release's SHASUMS256.txt. Never uses sudo.
# Usage: sh install.sh
# DESK_VERSION=0.1.0 picks a release instead of the latest one.
# DESK_DOWNLOAD_BASE points at another copy of the releases (tests use this).
set -eu

fail() {
  echo "desk install: $1" >&2
  exit 1
}

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "desk has no binary for the operating system '$(uname -s)' (only macOS and Linux)" ;;
esac

case "$(uname -m)" in
  x86_64 | amd64) cpu=x64 ;;
  arm64 | aarch64) cpu=arm64 ;;
  *) fail "desk has no binary for the CPU '$(uname -m)' (only x86_64 and arm64)" ;;
esac

# A shell running under Rosetta reports x86_64 on an Apple Silicon Mac.
if [ "$os" = darwin ] && [ "$cpu" = x64 ]; then
  if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then cpu=arm64; fi
fi
target="$os-$cpu"

command -v curl >/dev/null || fail "curl is needed to download desk"
# Checked here because set -u alone would stop late, and macOS /bin/sh then exits 0.
[ -n "${HOME:-}" ] || fail "HOME is not set"
if command -v shasum >/dev/null; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
elif command -v sha256sum >/dev/null; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
else
  fail "shasum or sha256sum is needed to check the download"
fi

base="${DESK_DOWNLOAD_BASE:-https://github.com/taimoorchatha/desk/releases}"
version="${DESK_VERSION:-}"
if [ -n "$version" ]; then
  url="$base/download/v${version#v}"
else
  url="$base/latest/download"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM

echo "desk install: downloading the $target build from $url"
curl -fsSL "$url/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || fail "could not download $url/SHASUMS256.txt"

# The pattern only admits a plain hash and file name, so nothing in the
# downloaded list can steer the next download or the paths below.
line=$(grep "^[0-9a-f]\{64\}  desk-[0-9A-Za-z.+-]*-$target\$" "$tmp/SHASUMS256.txt" | head -n 1 || true)
[ -n "$line" ] || fail "this release has no desk binary for $target"
expected=$(echo "$line" | cut -d ' ' -f 1)
name=$(echo "$line" | cut -d ' ' -f 3)

curl -fsSL "$url/$name" -o "$tmp/$name" || fail "could not download $url/$name"
actual=$(sha256 "$tmp/$name")
if [ "$actual" != "$expected" ]; then
  rm -f "$tmp/$name"
  fail "checksum mismatch for $name (expected $expected, got $actual); nothing was installed"
fi

bin_dir="$HOME/.local/bin"
mkdir -p "$bin_dir"
# mv would put the binary inside a directory and still report success.
# -d follows symlinks, so a link to a directory is refused too.
if [ -d "$bin_dir/desk" ]; then fail "$bin_dir/desk is a directory; move it away and run this again"; fi
# Copy beside the target, then rename, so a running desk is replaced whole.
cp "$tmp/$name" "$bin_dir/.desk.installing"
chmod 755 "$bin_dir/.desk.installing"
mv -f "$bin_dir/.desk.installing" "$bin_dir/desk"
echo "desk install: installed $name as $bin_dir/desk"

case ":$PATH:" in
  *":$bin_dir:"*) echo "desk install: run 'desk' to start" ;;
  *)
    echo "desk install: $bin_dir is not on your PATH. Add this line to ~/.zshrc or ~/.bashrc:"
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac
