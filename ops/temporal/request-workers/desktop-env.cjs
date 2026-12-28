'use strict';
// Feed the verified media service description on stdin. No secrets are read.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const service = JSON.parse(readFileSync(0, 'utf8'));
const container = service.template.containers[0];
const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]));
assert.equal(service.name, 'projects/urm-app-staging/locations/us-central1/services/urm-http-media-7052fd1ba1f7');
assert.equal(container.image, env.TEMPORAL_WORKER_IMAGE);
assert(readFileSync(__dirname + '/run-moses.sh', 'utf8').includes(' ' + container.image + ' node /app.cjs'));
assert(env.STAGING_PROVIDER_MODE === 'sandbox' && env.TEMPORAL_NAMESPACE === 'urm-app-staging.qwejt');
const keep =
  'NODE_ENV NODE_OPTIONS FIREBASE_PROJECT_ID GOOGLE_CLOUD_PROJECT GCLOUD_PROJECT NEXT_PUBLIC_FIREBASE_PROJECT_ID FIREBASE_STORAGE_BUCKET NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET FIREBASE_IMAGES_BUCKET NEXT_PUBLIC_FIREBASE_IMAGES_BUCKET FIREBASE_DATABASE_URL NEXT_PUBLIC_FIREBASE_DATABASE_URL FIREBASE_CONFIG STAGING_PROVIDER_MODE TEMPORAL_CONNECTION_MODE TEMPORAL_CLOUD_ACCOUNT_ID TEMPORAL_CLOUD_PROVIDER TEMPORAL_CLOUD_REGION TEMPORAL_ADDRESS TEMPORAL_NAMESPACE TEMPORAL_DEPLOYMENT_NAME TEMPORAL_BUILD_ID TEMPORAL_WORKER_IMAGE TEMPORAL_DISPATCHER_ENABLED TEMPORAL_MEDIA_CONCURRENCY TMPDIR TEMPORAL_MEDIA_MAX_SOURCE_BYTES TEMPORAL_MEDIA_MAX_OUTPUT_BYTES TEMPORAL_MEDIA_WORKSPACE_MAX_BYTES TEMPORAL_MEDIA_DISK_HEADROOM_BYTES REQUEST_RELEASE_ID REQUEST_ENABLED';
for (const key of keep.split(' ')) {
  assert(typeof env[key] === 'string' && !/[\r\n]/.test(env[key]));
  console.log(key + '=' + env[key]);
}
console.log(`GOOGLE_APPLICATION_CREDENTIALS=/run/urm-adc.json
PROCESS_AUDIO_TEMPORAL_YOUTUBE_RENDER_TARGET=moses
YOUTUBE_BROWSER_FALLBACK_ENABLED=false
YTDLP_USE_COOKIES_FOR_PUBLIC_VIDEOS=false
PYTHONPATH=/opt/youtube
YTDLP_JS_RUNTIME=deno:/usr/local/bin/deno
HOME=/tmp`);
