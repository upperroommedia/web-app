#!/usr/bin/env bash
# Staging only. The caller runs the monorepo install and builds the shared packages first.
set -euo pipefail
cd "$(dirname "$0")/../.."
project=urm-app-staging
region=us-central1
image="$region-docker.pkg.dev/$project/web-reads/api"
commit=$(git rev-parse HEAD)
[[ "${GITHUB_SHA:-$commit}" == "$commit" ]]
npm ci --prefix ops/web-reads --ignore-scripts --no-audit --no-fund
node ops/web-reads/build.mjs
node --test ops/web-reads/startup.test.cjs
# Ignore unrelated web changes. Include the deployment settings in the revision identity.
digest=$(cat ops/web-reads/{Dockerfile,.dockerignore,package*.json,dist/index.cjs,deploy.sh} | sha256sum | cut -c1-40)
if [[ "$(gcloud run services describe web-reads --region="$region" --project="$project" --format='value(metadata.labels.web-reads-source)' 2>/dev/null || true)" == "$digest" ]]; then
  echo "The staging read service already has this build"
  exit 0
fi
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf -- "$DOCKER_CONFIG"' EXIT
gcloud auth print-access-token | docker login --username oauth2accesstoken --password-stdin "https://$region-docker.pkg.dev"
docker build --platform linux/amd64 --provenance=false -t "$image:$commit" ops/web-reads
docker push "$image:$commit"
ref=$(gcloud artifacts docker images describe "$image:$commit" --project="$project" --format='value(image_summary.fully_qualified_digest)')
[[ "$ref" == "$image@sha256:"* ]]
# Leave the IAM invoker policy intact. New services start private for verification.
node scripts/temporal-deploy-guard.mjs --project "$project" -- \
  gcloud run deploy web-reads --project="$project" --region="$region" --quiet \
    --image="$ref" --service-account="web-reads@$project.iam.gserviceaccount.com" \
    --execution-environment=gen1 --min=0 --min-instances=0 --max=3 --max-instances=3 \
    --cpu-throttling --cpu-boost --cpu=1 --memory=512Mi --concurrency=40 --timeout=45 \
    --update-labels="web-reads-source=$digest" \
    --set-secrets=FUNCTIONS_SENTRY_DSN=FUNCTIONS_SENTRY_DSN:latest \
    --set-env-vars="GCLOUD_PROJECT=$project,GOOGLE_CLOUD_PROJECT=$project,FIREBASE_PROJECT_ID=$project,STAGING_PROVIDER_MODE=sandbox,SENTRY_RELEASE=web-reads@$commit"
