#!/bin/bash
set -eu
cd "$(dirname "$0")"
c="$PWD"
exec docker run \
  --rm \
  --name urm-direct-staging-youtube \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --read-only \
  --memory=4g \
  --cpus=4 \
  --pids-limit=400 \
  --env-file local.env \
  -v "$c/adc.json:/run/urm-adc.json:ro" \
  -v "$c/federation:/run/urm-identity:ro" \
  -v "$PWD/key:/run/temporal-key:ro" \
  -v "$PWD/scratch:/tmp" \
  -v "$PWD/python:/opt/youtube:ro" \
  -v "$PWD/bin/deno:/usr/local/bin/deno:ro" \
  -v "$PWD/moses.cjs:/app.cjs:ro" \
  us-central1-docker.pkg.dev/urm-app-staging/urm-temporal/worker@sha256:a488a27f7ef22510bbed46fa1d5346b0e1964ab47eef09fc82fcb1f2dca401d3 node /app.cjs "$@"
