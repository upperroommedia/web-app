ARG NODE_VERSION=22
ARG PNPM_VERSION=12.11.2
ARG PLAYWRIGHT_VERSION=1.66.1
ARG YT_DLP_VERSION=2026.12.12
ARG BGUTIL_YTDLP_POT_PROVIDER_VERSION=2.0.2
ARG DENO_VERSION=2.9.10

FROM node:${NODE_VERSION}-bookworm AS build
ARG PNPM_VERSION
WORKDIR /workspace

RUN npm install -g pnpm@${PNPM_VERSION}

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json ./
COPY patches ./patches
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY apps/browser-fallback/package.json apps/browser-fallback/package.json

RUN pnpm install --frozen-lockfile --filter @upperroom/browser-fallback... --ignore-scripts

COPY packages/contracts ./packages/contracts
COPY packages/shared ./packages/shared
COPY apps/browser-fallback ./apps/browser-fallback

RUN pnpm --dir packages/shared build && pnpm --dir packages/contracts build && pnpm --dir apps/browser-fallback build

FROM node:${NODE_VERSION}-bookworm-slim AS production
ARG PNPM_VERSION
ARG PLAYWRIGHT_VERSION
ARG YT_DLP_VERSION
ARG BGUTIL_YTDLP_POT_PROVIDER_VERSION
ARG DENO_VERSION

ENV NODE_ENV=production
WORKDIR /workspace

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 python3-pip ffmpeg curl unzip tar \
    && rm -rf /var/lib/apt/lists/*

RUN export DENO_INSTALL=/usr/local \
    && curl -fsSL https://deno.land/install.sh | sh -s -- v${DENO_VERSION} \
    && deno --version

RUN python3 -m pip install --break-system-packages --no-cache-dir \
      "yt-dlp[default]==${YT_DLP_VERSION}" \
      "bgutil-ytdlp-pot-provider==${BGUTIL_YTDLP_POT_PROVIDER_VERSION}" \
    && echo "yt-dlp version: $(yt-dlp --version)" \
    && python3 -m pip show bgutil-ytdlp-pot-provider

RUN npm install -g pnpm@${PNPM_VERSION}
RUN npm install -g playwright@${PLAYWRIGHT_VERSION} \
    && PLAYWRIGHT_BROWSERS_PATH=/ms-playwright playwright install --with-deps chromium

COPY --from=build --chown=node:node /workspace/package.json ./package.json
COPY --from=build --chown=node:node /workspace/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=build --chown=node:node /workspace/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/packages ./packages
COPY --from=build --chown=node:node /workspace/apps/browser-fallback ./apps/browser-fallback

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /workspace/apps/browser-fallback
USER node

CMD ["node", "./dist/index.js"]
