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

The media function `retrydeferredguestaudio` checks every five minutes for a first `cookie_session_stale_or_challenged` deferral between two minutes and one hour old. It checks the pending sermon and trim, the queue version and ownership, and Moses readiness before dispatching a single standard YouTube queue probe. A second deferral waits for normal auth recovery. The guest retry does not clear the signed-in session warning. Look for `Selected first YouTube deferral for guest retry` in Cloud Logging, then match the Moses event and the RTDB request's completed version.
