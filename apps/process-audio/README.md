# Process Audio

Firebase queues both file and YouTube jobs for private Cloud Run. MosesTheStrong is the only production YouTube downloader. Cloud Run verifies the transfer, trims and merges the audio, then saves both MP3s in Firebase Storage. File uploads work independently of Moses.

See the [Moses operations guide](../../ops/process-audio-moses-guest/README.md) for offline recovery, readiness checks, the Pi watchdog and provider relays. Production uses `PROCESS_AUDIO_RUNTIME_PROFILE=cloudrun`, `MOSES_GUEST_AUDIO_ONLY=true` and the project-specific guest token. The older local extraction profile exists for development and historical recovery tooling.

## Prerequisites

- Docker
- `pnpm`
- Google Cloud SDK
- A GCP project with the required service accounts and secrets

## Environment Variables

Core runtime:

- `GOOGLE_APPLICATION_CREDENTIALS`
- `PROCESS_AUDIO_BUCKET`
- `RUNTIME_ALERT_RECIPIENTS` or the Secret Manager binding used by deploy
- `PROCESS_AUDIO_RUNTIME_PROFILE=cloudrun|hetzner`
- `SENTRY_DSN`
- `SENTRY_ENVIRONMENT`
- `SENTRY_RELEASE`
- `SENTRY_TRACES_SAMPLE_RATE`
- `SENTRY_ENABLE_LOGS`
- `SENTRY_LOG_LEVELS`

YouTube extraction, Hetzner profile only:

- `YTDLP_POT_PROVIDER_BASE_URL`
- `YOUTUBE_BROWSER_FALLBACK_URL`
- `YOUTUBE_BROWSER_FALLBACK_ENABLED`
- `YOUTUBE_BROWSER_FALLBACK_TIMEOUT_MS`
- `BROWSER_FALLBACK_SHARED_SECRET` optional shared secret for non-Google fallback hosts
- `BROWSER_FALLBACK_AUTH_MODE=auto|id_token|shared_secret|none`
- `YTDLP_USE_COOKIES_FOR_PUBLIC_VIDEOS=false` on Hetzner; cookies remain available only as classified fallback
- `YTDLP_CONCURRENT_FRAGMENTS=1`
- `YTDLP_M3U8_FFMPEG_DOWNLOADER_ARGS`
- `YTDLP_COOKIE_HEALTHCHECK_ENABLED=true`
- `YOUTUBE_RETRY_DELAY_MS=1500`
- `YOUTUBE_PUBLIC_PROVIDER_MAX_ATTEMPTS=1`
- `YOUTUBE_COOKIE_PROVIDER_MAX_ATTEMPTS=1`
- `YOUTUBE_COOKIE_CIRCUIT_BREAKER_MINUTES=30`
- `YTDLP_SLEEP_REQUESTS_SECONDS=2`
- `YTDLP_SLEEP_INTERVAL_SECONDS=1`
- `YTDLP_MAX_SLEEP_INTERVAL_SECONDS=3`
- `YTDLP_JS_RUNTIME=deno`

## Local Development

From the monorepo root, build the image:

```bash
docker build --build-arg PROCESS_AUDIO_RUNTIME_PROFILE=hetzner --file apps/process-audio/Dockerfile --tag process-audio .
```

Run the container against real Firebase:

```bash
docker run \
  -e GOOGLE_APPLICATION_CREDENTIALS="/Users/yasaad/Downloads/urm-app-firebase-adminsdk-p39zx-aec4d133ad.json" \
  -v /Users/yasaad/Downloads/urm-app-firebase-adminsdk-p39zx-aec4d133ad.json:/Users/yasaad/Downloads/urm-app-firebase-adminsdk-p39zx-aec4d133ad.json \
  --env-file .env \
  -p 8080:8080 \
  process-audio
```

Run the container against the Firebase emulator:

```bash
docker run \
  -e NODE_ENV=development \
  -e GOOGLE_APPLICATION_CREDENTIALS="/Users/yasaad/Downloads/urm-app-firebase-adminsdk-p39zx-aec4d133ad.json" \
  -e FIREBASE_EMULATOR_HOST="host.docker.internal" \
  -e FIRESTORE_EMULATOR_PORT="8081" \
  -e FIREBASE_AUTH_EMULATOR_PORT="9099" \
  -e FIREBASE_STORAGE_EMULATOR_PORT="9199" \
  -e FIREBASE_DATABASE_EMULATOR_PORT="9000" \
  -v /Users/yasaad/Downloads/urm-app-firebase-adminsdk-p39zx-aec4d133ad.json:/Users/yasaad/Downloads/urm-app-firebase-adminsdk-p39zx-aec4d133ad.json \
  --env-file .env \
  -p 8080:8080 \
  process-audio
```

## Local Docker Validation Loop

The repo now contains a reproducible YouTube validation harness that mirrors the production topology:

- `server`
- `ytdlp-pot-provider`
- `browser-fallback`
- deterministic fake `yt-dlp` scenarios for negative-path tests

From the monorepo root, run the loop:

```bash
pnpm --dir apps/process-audio verify:youtube:loop
```

Equivalent direct command:

```bash
bash scripts/test-youtube-loop.sh
```

The loop validates:

- public-path success without cookies
- stale-cookie classification and circuit-breaker behavior
- browser fallback for direct URL resolution
- browser fallback for section downloads

Artifacts are written to `.tmp/youtube-loop/`.

Deployment rule:

- Do not deploy YouTube extraction changes until the local loop passes.

## Observability

Use Cloud Logging for the Cloud Run processor, the Firebase dispatcher and the scheduled recovery function. The [Sentry setup](../../docs/SENTRY_SETUP.md) describes Firebase instrumentation. Use the local container logs on Moses for per-video download evidence.

## Local Test Topology

`compose.youtube-test.yaml` adds:

- `browser-fallback`
  - mock service implementing `POST /fallback`
  - `GET /healthz`
  - `GET /session-status`
- `ytdlp-pot-provider`
  - bgutil provider container
- `server`
  - same app container with YouTube env vars wired for the local loop

The validation harness uses deterministic scenarios for:

- public success
- public bot challenge
- stale cookie failure
- provider unavailable
- browser fallback recovery

Keep at least one live smoke test in staging, but use the deterministic local loop as the default regression gate.

## Deploying to Google Cloud Run

The production workflow runs `scripts/deploy-process-audio.sh production <commit>`. Grant the Cloud Run runtime service account access to `MOSES_GUEST_AUDIO_TOKEN` and `RUNTIME_ALERT_RECIPIENTS` in the target project. Keep the service private and check the authenticated `/internal/audio-health` response for `mosesOnly` and `mosesConfigured`. Use the deployment branch specific to each environment. Staging has separate Temporal orchestration and sandbox controls.

## Download the Latest yt-dlp Binary

[https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp](https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp)
