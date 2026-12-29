#!/bin/sh
# Install the Fibre CLI on macOS or Linux:
#
#   curl -fsSL https://fibre.dev/install.sh | sh
#
# Downloads the standalone `fibre` binary for this system from the latest release, checks its SHA-256, and puts it
# in ~/.fibre/bin. Choose another folder with FIBRE_INSTALL_DIR, a version with FIBRE_VERSION (such as v0.1.0), or
# another place to download from with FIBRE_DOWNLOAD_BASE (a mirror holding the release's files).
set -eu

repo="fibre-dev/fibre-cli"
dir="${FIBRE_INSTALL_DIR:-$HOME/.fibre/bin}"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "fibre: this script is for macOS and Linux; on Windows use install.ps1" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) echo "fibre: no build for $(uname -m) yet" >&2; exit 1 ;;
esac

asset="fibre-$os-$arch"
if [ -n "${FIBRE_DOWNLOAD_BASE:-}" ]; then base="$FIBRE_DOWNLOAD_BASE"
elif [ -n "${FIBRE_VERSION:-}" ]; then base="https://github.com/$repo/releases/download/$FIBRE_VERSION"
else
  # the newest version, looked up once: right after a release, "latest" can name two versions for the two downloads
  tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest")"
  tag="${tag##*/}"
  case "$tag" in
    v[0-9]*) base="https://github.com/$repo/releases/download/$tag" ;;
    *) base="https://github.com/$repo/releases/latest/download" ;;
  esac
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "Downloading ${asset}..."
curl -fsSL "$base/$asset" -o "$tmp/fibre"
curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"

expected="$(grep " $asset\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)"
if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$tmp/fibre" | cut -d' ' -f1)"; else actual="$(shasum -a 256 "$tmp/fibre" | cut -d' ' -f1)"; fi
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  echo "fibre: the download does not match its checksum; nothing was installed" >&2
  exit 1
fi

mkdir -p "$dir"
mv "$tmp/fibre" "$dir/fibre"
chmod 755 "$dir/fibre"
echo "Installed $("$dir/fibre" --version) in $dir/fibre"

case ":$PATH:" in
  *":$dir:"*) ;;
  *)
    echo
    echo "Add it to your PATH, for example in ~/.zshrc or ~/.bashrc:"
    echo "  export PATH=\"$dir:\$PATH\""
    ;;
esac
echo
echo "Next: fibre login"
