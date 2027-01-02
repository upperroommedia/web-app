#!/usr/bin/env bash
# Deploy only the classic Firebase Hosting site from a clean checkout of a commit on main.
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  staging) project=urm-app-staging; environment=staging ;;
  prod) project=urm-app; environment=production ;;
  *) echo 'Expected staging or prod' >&2; exit 2 ;;
esac

commit=$(git rev-parse HEAD)
# main can move while this runs. The next staging run deploys whatever is newer.
git fetch --quiet --no-tags origin refs/heads/main
if ! git merge-base --is-ancestor "$commit" FETCH_HEAD || [[ -n "$(git status --porcelain)" ]]; then
  echo 'Use a clean checkout of a commit on origin/main' >&2
  exit 1
fi

# Keep privileged credentials out of the browser build and its output.
endpoint="https://us-central1-$project.cloudfunctions.net/youtubeauthstatus"
if [[ $(curl -sS -o /dev/null --max-time 60 -w '%{http_code}' "$endpoint") != 401 ]]; then
  echo 'Deploy the protected YouTube status function before switching the web app' >&2
  exit 1
fi
read_secret() {
  gcloud secrets versions access latest --project="$project" --secret="$1"
}
pnpm run build:packages
config=firebase.web.json
if [[ "$project" == "urm-app-staging" ]]; then
  bash ops/web-reads/deploy.sh
  config=firebase.web.staging.generated.json
  trap 'rm -f -- "$config"' EXIT
  node ops/web-reads/hosting.cjs > "$config"
fi
(
  NEXT_PUBLIC_ALGOLIA_APP_ID=$(read_secret ALGOLIA_APP_ID)
  NEXT_PUBLIC_SENTRY_DSN=$(read_secret WEB_APP_SENTRY_DSN)
  SENTRY_AUTH_TOKEN=$(read_secret WEB_APP_SENTRY_AUTH_TOKEN)
  : "${NEXT_PUBLIC_ALGOLIA_APP_ID:?}" "${NEXT_PUBLIC_SENTRY_DSN:?}" "${SENTRY_AUTH_TOKEN:?}"
  export NEXT_PUBLIC_ALGOLIA_APP_ID NEXT_PUBLIC_SENTRY_DSN SENTRY_AUTH_TOKEN
  export NEXT_PUBLIC_SENTRY_RELEASE="web-app@$environment-$commit"
  pnpm --dir apps/web run "build:$1"
)
if [[ "$project" == "urm-app-staging" ]]; then
  node scripts/build-staging-thumbnails.mjs
  node scripts/retain-hosting-assets.mjs
fi
if [[ -n "$(find apps/web/dist -name '*.map' -print -quit)" ]]; then
  echo 'Source maps remain in the public artifact' >&2
  exit 1
fi
pnpm exec firebase emulators:exec --only hosting --project demo-temporal-ci --config firebase.web.json \
  'node scripts/tests/static-web-smoke.mjs --hosting-emulator'
# The message names the live commit for scripts/release-live.mjs.
GITHUB_SHA="$commit" node scripts/temporal-deploy-guard.mjs --project "$project" -- \
  pnpm exec firebase deploy --only hosting --config "$config" --project "$project" --message "$commit" --non-interactive
