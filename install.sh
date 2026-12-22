#!/bin/sh
# Installs desk for this computer into ~/.local/bin, after checking the
# download against the release's SHASUMS256.txt, then starts it as your
# login service and opens it in your browser, signed in. Never uses sudo.
# A service installed before is left as it is, with its own port, workspace
# and data folder.
# The service keeps its data in $DESK_HOME, or ~/.desk without it, and refuses
# a folder that holds files desk didn't make.
# Usage: sh install.sh [--no-service]
#   or:  curl -fsSL <this file's address> | sh -s -- --no-service
# --no-service installs the binary only, and starts nothing.
# DESK_VERSION=0.1.0 picks a release instead of the latest one.
# DESK_DOWNLOAD_BASE points at another copy of the releases (tests use this).
#
# Everything runs from main, called on the last line, so a download that
# `curl | sh` cut short runs nothing.
set -eu

fail() {
  echo "desk install: $1" >&2
  exit 1
}

# The binary is installed by now, so nothing here fails the install: each
# step says what went wrong and how to go on.
start_service() {
  # Installing again is how desk is upgraded, and a service from an earlier
  # install has its own --port and --workspace, which a second
  # `service install` would put back to the defaults.
  service_status=$("$1" service status --json 2>/dev/null || true)
  case "$service_status" in
    *'"installed":true'*)
      echo "desk install: kept the desk service you installed before, with its port, workspace and data folder. It runs the old version until it restarts; to restart it now, run 'desk service install' again with the --port, --workspace and DESK_HOME you gave it."
      return 0
      ;;
  esac
  # Exits non-zero, and starts nothing, when it can't run; 6 is a data folder
  # it won't use. A desk run by hand doesn't check the folder, so after a 6 it
  # mustn't be suggested.
  service_exit=0
  "$1" service install || service_exit=$?
  if [ "$service_exit" -eq 6 ]; then
    echo "desk install: desk is installed, but its service isn't running: it won't use that data folder (see above). Pick another folder with 'DESK_HOME=/path/to/folder desk service install', and don't run 'desk' on that folder by hand." >&2
    return 0
  fi
  if [ "$service_exit" -ne 0 ]; then
    echo "desk install: desk is installed, but its service isn't running; see above, or run 'desk' to start it by hand" >&2
    return 0
  fi
  # Over SSH the service has printed how to reach desk from your laptop, with
  # a link that a second one would end.
  if [ -n "${SSH_CONNECTION:-}" ]; then return 0; fi
  # desk's guard answers 401 to a request with no session once desk serves.
  port="${DESK_PORT:-4141}"
  tries=0
  while true; do
    # curl prints 000 and fails while nothing listens on the port yet.
    answer=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$port/api/status" || true)
    if [ "$answer" = 401 ]; then break; fi
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then
      echo "desk install: the service hasn't answered on port $port yet; run 'desk open' in a moment" >&2
      return 0
    fi
    sleep 1
  done
  # The service runs on this shell's DESK_HOME, so `desk open` finds it there.
  "$1" open || echo "desk install: run 'desk open' to open desk in your browser" >&2
}

main() {
  no_service=0
  for arg in "$@"; do
    case "$arg" in
      --no-service) no_service=1 ;;
      *) fail "unknown option '$arg' (the only one is --no-service)" ;;
    esac
  done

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
    *":$bin_dir:"*) ;;
    *)
      echo "desk install: $bin_dir is not on your PATH. Add this line to ~/.zshrc or ~/.bashrc:"
      echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
      ;;
  esac
  if [ "$no_service" = 1 ]; then
    echo "desk install: run 'desk' to start it"
  else
    start_service "$bin_dir/desk"
  fi
}

main "$@"
