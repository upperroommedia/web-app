# MosesTheStrong guest audio monitoring

Monitor the production relay at `https://moses-guest.upperroommedia.org`. Both endpoints accept unauthenticated GET and HEAD requests and return `Cache-Control: no-store`. Keep the existing bearer token requirement on both acquisition routes. If tunnel ingress filters by path, forward only the two additional exact paths to the same loopback origin.

| Path | HTTP 200 | HTTP 503 |
| --- | --- | --- |
| `/healthz` | The process is serving and cleanup is healthy | Shutdown or unrecoverable cleanup failure |
| `/readyz` | Dependencies are accessible and the latest download passed within 15 minutes | Startup, stale or failed check, missing dependency, or failed liveness |

Use liveness for restart decisions and readiness for download alerts. The `busy` flag describes current sermon activity. A busy worker can remain healthy.

At startup and 10 minutes after each completed check, the relay downloads public YouTube audio with its regular cookie-free yt-dlp configuration. The default video is `jNQXAC9IVRw`. To change it, set `MOSES_GUEST_CANARY_VIDEO_ID` to an 11-character public video ID with a short audio track and restart the relay. The check has a 4 MiB ceiling and a 45-second timeout. FFprobe must find a single audio stream, packets and a positive duration. Temporary media is deleted. Monitoring requests never start downloads.

Sermons take priority. The relay skips a busy slot or stops an active check, waits for cleanup and retries the check after 30 seconds. A preempted check leaves the previous result unchanged. Check `youtube.checkedAt`, `youtube.fresh`, `youtube.bytes` and `youtube.reason` to distinguish stale results from failed downloads.

Run `node --test ops/process-audio-moses-guest/acquire.test.mjs` from the repository root. After deployment, verify both public URLs and confirm that `youtube.checkedAt` advances on the next interval.

## Acquisition logs

Each accepted download with a valid payload emits a single JSON event named `moses_guest_audio`. Match the YouTube video ID and timestamp to the queued sermon. Check `stage`, `status` and `elapsedMs` first. On a tool failure, `upstreamStatus` is the HTTP code reported by the tool, while `status` is the relay outcome. A true `challengeFailed` records a solver warning and does not prove it caused a later HTTP error. The relay classifies the last 16 KiB of stderr in memory and never logs raw tool output, URLs, headers or credentials.

For whole-sermon requests only, a normal yt-dlp exit reporting HTTP 403, 500, 502, 503 or 504 triggers one fresh attempt after one second. Both attempts share the original deadline. The event's `retry` field preserves the first failure even when the second attempt succeeds. Rate limits, sign-in prompts, canaries, section recovery and validation failures do not trigger this retry.

## Production recovery

The retryable Firestore create trigger owns the initial request. A repeated callable with the same active request version leaves that delivery alone. The media functions write the sanitized request and its task ID to Realtime Database in one update before sending a task. The private Cloud Run service handles both upload types. It downloads YouTube audio exclusively through Moses and verifies the transfer before processing. Videos that require a signed-in YouTube session can fail. Administrators can check the queue and download test at `/admin/youtube-auth`.

The request lives at `processAudioRequests/{sermonId}`. Its pending index at `processAudioQueues/youtube/mosesPending/{sermonId}` contains only the task ID. Both survive an outage independently of Cloud Tasks retention. A busy host, a disconnected tunnel or an interrupted transfer returns the sermon to pending. A confirmed download or processing failure gets bounded retries. Successful and terminal deliveries clear the index. A new edit supersedes an older delivery.

Every five minutes `retrydeferredguestaudio` checks for outstanding work. Once Moses is ready and idle, it checks the saved task under the sermon claim. It replaces a missing task only for a live pending or processing sermon. It skips a current task, an active lock or reserved recovery work. A failed task lookup leaves ownership intact. Look for `Restored missing Moses audio delivery` followed by `Moses supplied verified guest audio` and `Completed process-audio request successfully` in Cloud Logging. To request an immediate pass after fixing an outage, run

```sh
gcloud scheduler jobs run firebase-schedule-retrydeferredguestaudio-us-central1 --project urm-app --location us-central1
```

## Host services

The production and staging tunnels use different credentials, tokens and loopback listeners. The guest container runs `acquire.mjs` with Node, yt-dlp, Deno, ffmpeg and ffprobe. Set `MOSES_GUEST_TOKEN` from that project's `MOSES_GUEST_AUDIO_TOKEN` secret. Bind the guest to loopback, allow one download, and use a read-only filesystem with a writable 384 MiB tmpfs at `/tmp`. Use Docker restart policy `unless-stopped` and enable the user tunnel service with login lingering. The Pi identifies the production guest by its container name and command, so keep both stable.

| Service | Production | Staging |
| --- | --- | --- |
| Download host | moses-guest.upperroommedia.org | moses-guest-staging.upperroommedia.org |
| Guest port | 8791 | 8792 |
| Provider host | yt-worker.upperroommedia.org | yt-worker-staging.upperroommedia.org |
| Provider port | 8793 | 8794 |

Run the compiled `dist/mosesProviderRelay.js` from the process-audio image in separate containers with `FIREBASE_PROJECT_ID` and that project's `PROVIDER_EGRESS_RELAY_TOKEN`. Map port 8080 to the loopback ports above. Route only `/healthz` and `/internal/provider-relay/*` on these hostnames. SoundCloud and Subsplash publishing need Moses online. For a large SoundCloud track the relay fetches the public sermon from its fixed environment bucket, verifies the length and streams it into the multipart upload. Never forward the relay token to a provider.

## Watchdog checks

```sh
ssh piwatchdog 'cd ~/moses-watchdog && ./watchdog.py --status && ./watchdog.py --probe && systemctl --user is-active moses-watchdog.timer'
systemctl --user is-active urm-youtube-moses-production-pr277-tunnel.service
docker logs --tail 20 urm-production-moses-guest-pr277
curl -fsS https://moses-guest.upperroommedia.org/readyz
curl -fsS https://yt-worker.upperroommedia.org/healthz
```

The Pi checks every 15 seconds. It checks local liveness before restarting an unresponsive guest and requires sustained host failure plus LAN checks before power recovery. A failing YouTube readiness check alone does not justify a power cycle. Firmware must restore power after an AC interruption for unattended hardware recovery. Queue durability is independent of the Pi. Check the active schedule, task queue and saved request if the host is healthy but processing has not resumed after the next pass.

## Recently ended livestreams

A post-live archive can expose fragmented DASH audio before a progressive file
exists. Prefer the HTTPS audio track and accept audio-only DASH with up to 24
parallel fragment downloads. Keep the same byte and time ceilings. A missing
fragment invalidates the file. Require the complete single-stream probe and
digest before processing. The whole-file endpoint reports 425 with
`X-Moses-Download: format_pending` when no eligible format is available.
The queue retains the request for the next scheduled retry.

For a guest update, install this directory's `acquire.mjs` in the pinned
media runtime at `/opt/urm-moses-guest/acquire.mjs`. Keep Node as the entry
point, verify the new image in isolation, then rotate the staging and production
guests separately while idle. Check both the public readiness probe and the
watchdog after rotation. Updating Cloud Run does not replace either local guest.
