FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
WORKDIR /srv
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --chmod=0444 dist/index.cjs .
ENV NODE_ENV=production NODE_COMPILE_CACHE=/srv/cache
RUN mkdir cache && chown node:node cache
USER node
RUN FIREBASE_PROJECT_ID=urm-app-staging STAGING_PROVIDER_MODE=sandbox node -e "require('./index.cjs')"
CMD ["node", "index.cjs"]
