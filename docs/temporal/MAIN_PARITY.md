# Staging integration through main 0e184051

The staging integration keeps a single durable intent per upload. It includes all 26 commits on main since the common base `d3b61d6e`. The table records how their final behavior maps to staging.

| Main changes | Staging behavior |
| --- | --- |
| SoundCloud uploads, `51b2df21` and `0e184051` | Rebuild the multipart body once after an explicit HTML 400 on the upload POST. Keep both attempts under the original provider receipt. Never repeat a timeout or an ambiguous write. Sandbox requests stay in the staging provider sandbox. The production relay can look up large legacy recordings by sermon ID. Immutable audio keeps its pinned generation. |
| Subsplash validation and tag persistence, `99471e13`, `001253d1`, `ac929af8` | Validate selections before admission. Use the Temporal allocation and readback recovery from PR #291 at `313a3e43`. Save the allocated media ID, PATCH the tags and verify them with a fresh GET. A new click can rejoin the original readback. |
| Uploader and audio formats, `ee9ca63f` | Keep the existing client utility and single Temporal submission. Exclude silent livestream formats in the native downloader and browser fallback. |
| Firebase session recovery, `fb51dbf5` | Missing sessions return an unauthenticated response without an operational alert. The current server-side role check remains authoritative. |
| Moses pilot, recovery and retirement through `0e184051` | Keep the production guest tools and provider relay. Staging uses the [dedicated Temporal renderer](MOSES_YOUTUBE_STAGING.md), verified guest identity and original execution journal. Only Moses may receive a new render. Both automatic Hetzner deploy workflows are retired. |

The interim production pilot, one-off recovery commands, former fallback policy and RTDB scheduler are superseded on staging. Creating a second queue here would give the same upload two execution owners. The production guest endpoint cannot prove that the staging renderer is active.

A branch merge leaves the frozen release and spending cap in place. A staging Media release needs its own signed activation, current worker image, admission checks and end-to-end test. Verify that the renderer uses the version in `apps/process-audio/yt-dlp.lock` and that Activity shows a single job after an offline upload recovers.
