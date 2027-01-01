#!/usr/bin/env bash
# Runs a command in video/ inside a pinned Debian bookworm container (glibc 2.36), because
# Remotion's browser needs glibc 2.31 or newer and libgbm, and the render is then the same on any
# host with Docker. The repository does not carry the video's dependencies: video/ is copied in and
# installed there from its own package.json. There is no lockfile: the direct dependencies are exact
# versions, what they bring may differ between runs. tmp/video is mounted at /out for the results.
#   scripts/video-docker.sh 'pnpm exec remotion still src/index.ts BlinkIntro /out/poster.png --frame=60'
set -euo pipefail
[ $# -ge 1 ] || { echo "usage: $0 <command to run in video/>" >&2; exit 2; }
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$root/tmp/video"
exec docker run --rm \
  -v "$root:/src:ro" \
  -v "$root/tmp/video:/out" \
  -v blink-video-pnpm-store:/pnpm-store \
  node:22.23.1-bookworm-slim bash -c '
set -euo pipefail
apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates libgbm1 libnss3 libatk-bridge2.0-0 libx11-xcb1 libxcomposite1 libxdamage1 libxrandr2 libasound2 libxkbcommon0 libgtk-3-0 libdrm2 libxfixes3 libpango-1.0-0 libcairo2 libcups2
mkdir /work && cd /src/video && tar --exclude=./node_modules -cf - . | tar -xf - -C /work
cd /work && corepack enable
corepack prepare "$(node -p "require(\"/src/package.json\").packageManager")" --activate
export pnpm_config_store_dir=/pnpm-store
# Remotion brings esbuild, whose install script is not needed: left unrun instead of failing. Set for
# every pnpm call, since `pnpm exec` checks the install again.
export pnpm_config_strict_dep_builds=false
pnpm install
bash -c "$0"' "$*"
