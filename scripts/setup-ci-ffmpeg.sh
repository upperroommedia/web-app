#!/usr/bin/env bash
# CI fixtures only. The b6.1.1 release tag contains the Linux x64 7.0.2 static pair.
set -euo pipefail
[[ $(uname -sm) == 'Linux x86_64' ]]
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

fetch() {
  local tool=$1 digest=$2
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
    --connect-timeout 10 --max-time 60 --retry 3 --retry-all-errors --retry-max-time 140 \
    --output "$tool.gz" "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/$tool-linux-x64.gz"
  echo "$digest  $tool.gz" | sha256sum --check -
  gzip -dc "$tool.gz" > "$tool"
}

fetch ffmpeg bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa &
encoder=$!
fetch ffprobe 25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067 &
probe=$!
status=0
wait "$encoder" || status=1
wait "$probe" || status=1
(( status == 0 )) || exit 1

chmod 0755 ffmpeg ffprobe
./ffmpeg -version
./ffprobe -version
./ffmpeg -v error -f lavfi -i anullsrc -t 0.2 -c:a libmp3lame sample.mp3
test "$(./ffprobe -v error -show_entries stream=codec_name -of csv=p=0 sample.mp3)" = mp3

# The native canary requires regular root-owned executables at these image paths.
if [[ ${1:-} != --check-only ]]; then
  sudo install -o root -g root -m 0755 ffmpeg ffprobe /usr/local/bin/
  cmp ffmpeg /usr/local/bin/ffmpeg
  cmp ffprobe /usr/local/bin/ffprobe
fi
