ARG NODE_VERSION=22
ARG PNPM_VERSION=12.11.2
FROM node:${NODE_VERSION}-bookworm AS media-tools
# Upstream release tarballs are retained. Pin the bytes verified with the
# FFmpeg release key FCF986EA15E6E293A5644F10B4322F04D67658D8.
ARG FFMPEG_VERSION=8.1.4
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl g++ libgnutls28-dev libmp3lame-dev make nasm pkg-config xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src/ffmpeg
RUN curl -fsSL --retry 3 "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" -o /tmp/ffmpeg.tar.xz \
    && echo "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac  /tmp/ffmpeg.tar.xz" | sha256sum --check --strict \
    && tar -xJf /tmp/ffmpeg.tar.xz --strip-components=1 \
    && rm /tmp/ffmpeg.tar.xz \
    && ./configure --disable-autodetect --disable-debug --disable-doc --disable-ffplay --enable-libmp3lame --enable-gnutls \
    && make -j2 ffmpeg ffprobe \
    && install -m 0755 ffmpeg ffprobe /usr/local/bin/ \
    && ffmpeg -version | head -n 1 | grep -F "ffmpeg version ${FFMPEG_VERSION}" \
    && ffmpeg -v error -f lavfi -i sine=frequency=440:duration=1 -c:a libmp3lame /tmp/test.mp3 \
    && ffmpeg -v error -i /tmp/test.mp3 -c:a aac /tmp/test.m4a \
    && ffprobe -v error -show_entries stream=codec_name -of csv=p=0 /tmp/test.m4a | grep -Fx aac \
    && rm /tmp/test.mp3 /tmp/test.m4a

FROM node:${NODE_VERSION}-bookworm AS build
ARG PNPM_VERSION
WORKDIR /workspace
ENV CI=true
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@${PNPM_VERSION}
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json ./
COPY patches ./patches
COPY apps/temporal-worker/package.json apps/temporal-worker/package.json
COPY apps/process-audio/package.json apps/process-audio/package.json
COPY functions/package.json functions/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/orchestration/package.json packages/orchestration/package.json
COPY function-kits/firestore-send-email/package.json function-kits/firestore-send-email/package.json
COPY function-kits/firestore-algolia-search/package.json function-kits/firestore-algolia-search/package.json
# Installation is constrained to the worker and real provider adapter dependencies.
RUN pnpm install --frozen-lockfile --filter @upperroom/temporal-worker... --filter ./functions... --ignore-scripts
RUN pnpm rebuild @swc/core
COPY . .
RUN pnpm --dir packages/shared build && pnpm --dir packages/contracts build && pnpm --dir packages/orchestration build
RUN pnpm --dir function-kits/firestore-send-email build
RUN pnpm --dir apps/temporal-worker build
# Keep build/test CLIs out of the serving image; preserve workspace runtime links.
RUN pnpm install --prod --offline --frozen-lockfile --filter @upperroom/temporal-worker... --filter ./functions... --ignore-scripts
# Check the final production layout, after pruning, rather than trusting the
# development tree's protobuf identity for Temporal CLI/Cloud JSON replay.
RUN node scripts/check-temporal-history-runtime.mjs
RUN node apps/process-audio/scripts/patch-google-oauth-transport.cjs

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG TEMPORAL_IMAGE_BUILD_ID
LABEL org.opencontainers.image.revision=${TEMPORAL_IMAGE_BUILD_ID}
RUN printf '%s' "${TEMPORAL_IMAGE_BUILD_ID}" | grep -Eq '^[0-9a-f]{40}$' \
    && printf '%s\n' "${TEMPORAL_IMAGE_BUILD_ID}" > /etc/temporal-worker-build-id \
    && chmod 0444 /etc/temporal-worker-build-id
ARG YT_DLP_VERSION=2026.08.19
ARG BGUTIL_YTDLP_POT_PROVIDER_VERSION=1.3.2
ARG DENO_VERSION=2.9.5
ENV NODE_ENV=production PORT=8080
ENV FFMPEG_PATH=/usr/local/bin/ffmpeg FFPROBE_PATH=/usr/local/bin/ffprobe YTDLP_PATH=/usr/local/bin/yt-dlp
ENV TEMPORAL_WORKFLOW_BUNDLE=/workspace/apps/temporal-worker/lib/workflow-bundle.js
WORKDIR /workspace
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libgnutls30 libmp3lame0 unzip python3 python3-pip aria2 tini \
    && python3 -m pip install --break-system-packages --no-cache-dir "yt-dlp[default]==${YT_DLP_VERSION}" "bgutil-ytdlp-pot-provider==${BGUTIL_YTDLP_POT_PROVIDER_VERSION}" \
    && rm -rf /var/lib/apt/lists/*
# Deno v2.9.5 release asset digests from the publisher's GitHub release API.
RUN arch="$(dpkg --print-architecture)" \
    && case "$arch" in amd64) deno_arch=x86_64; deno_sha=8b010a3b1a4a0188a67cdb8a7a27348b2a501af78aec7fc74f2ace167368d530 ;; arm64) deno_arch=aarch64; deno_sha=6b7cae3a8fc4385a59dea3146fcb8bad7fea4230e0ad36a8c692afacbc254be0 ;; *) exit 1 ;; esac \
    && curl -fsSL "https://github.com/denoland/deno/releases/download/v${DENO_VERSION}/deno-${deno_arch}-unknown-linux-gnu.zip" -o /tmp/deno.zip \
    && echo "${deno_sha}  /tmp/deno.zip" | sha256sum --check --strict \
    && unzip /tmp/deno.zip -d /usr/local/bin && rm /tmp/deno.zip \
    && deno --version | head -n 1 | grep -F "deno ${DENO_VERSION}" \
    && yt-dlp --version | grep -Fx "${YT_DLP_VERSION}"
COPY --from=media-tools /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/bin/
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/packages ./packages
COPY --from=build --chown=node:node /workspace/function-kits ./function-kits
COPY --from=build --chown=node:node /workspace/functions ./functions
COPY --from=build --chown=node:node /workspace/apps/process-audio ./apps/process-audio
COPY --from=build --chown=node:node /workspace/apps/temporal-worker ./apps/temporal-worker
USER node
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/temporal-worker/lib/apps/temporal-worker/src/launcher.js"]
