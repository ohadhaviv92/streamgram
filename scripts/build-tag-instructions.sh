#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT

# Rebuild every language by default, or pass language codes (e.g. he ru ar).
languages=("$@")
if [ ${#languages[@]} -eq 0 ]; then
  languages=(en he ru ar es)
fi

for language in "${languages[@]}"; do
  case "$language" in en|he|ru|ar|es) ;; *) echo "Unsupported language: $language" >&2; exit 1 ;; esac
  # Encode one self-contained segment. All five hours reference these same bytes.
  # Silent audio improves compatibility with TV media players.
  ffmpeg -hide_banner -loglevel error \
    -loop 1 -framerate 1 -i "public/assets/tag-assistant/instructions-$language.png" \
    -f lavfi -i anullsrc=r=48000:cl=stereo -t 10 \
    -vf scale=1920:1080 -c:v libx264 -preset slow -tune stillimage \
    -crf 26 -x264-params psy=0 -pix_fmt yuv420p -r 1 -g 10 -sc_threshold 0 \
    -c:a aac -b:a 32k -f hls -hls_time 10 -hls_list_size 0 -hls_playlist_type vod \
    -hls_segment_filename "$work_dir/segment-%d.ts" -y "$work_dir/source.m3u8"
  node - "$language" "$work_dir" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [language, work] = process.argv.slice(2);
const source = fs.readFileSync(path.join(work, 'source.m3u8'), 'utf8');
const durations = [...source.matchAll(/^#EXTINF:([\d.]+),/gm)];
if (durations.length !== 1 || Number(durations[0][1]) !== 10) {
  throw new Error('Expected exactly one ten-second media segment');
}
const directory = 'public/assets/tag-assistant';
const segment = `instructions-${language}.ts`;
fs.copyFileSync(path.join(work, 'segment-0.ts'), path.join(directory, segment));
const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10',
  '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
for (let i = 0; i < 1800; i++) {
  // The endpoint offsets PTS/DTS/PCR in memory, so seeking sees a continuous clock.
  lines.push('#EXTINF:10.000000,', `hls/${language}/${i}.ts`);
}
lines.push('#EXT-X-ENDLIST');
fs.writeFileSync(path.join(directory, `instructions-${language}.m3u8`), lines.join('\n') + '\n');
NODE
done
