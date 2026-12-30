# Page performance

## Production

[Firebase Performance](https://console.firebase.google.com/project/urm-app/performance) receives custom browser traces after deployment of the instrumented web build. [Page dependencies and cold starts](https://console.cloud.google.com/monitoring/dashboards/builder/eac4d3b0-39b5-48b0-b370-9fd9b90b2da0?project=urm-app) covers the current web backend, web reads and catalog functions. [Worker health and publishing](https://console.cloud.google.com/monitoring/dashboards/builder/b328ba1d-d63c-496d-be99-8e508615106f?project=urm-app) includes worker requests, startup, instance counts and logs. Publishing panels require live Temporal activity. An empty chart alone cannot confirm success or zero instances.

## Staging

[Firebase Performance](https://console.firebase.google.com/project/urm-app-staging/performance) shows browser traces.
[Cloud Monitoring](https://console.cloud.google.com/monitoring/dashboards/builder/55e8a92e-7ad3-48e4-a146-a143e23ca057?project=urm-app-staging) shows the backend services used by these pages. The charts use built-in Cloud Run metrics in five-minute windows. No synthetic probes or minimum instances are needed. A missing startup sample means no startup was observed in the window. HTTP preflights count as requests.

## Browser

Use the Firebase custom traces tab. Compare the same navigation type and outcome. For an individual reproduction, on staging filter the browser console at verbose level for `[urm-perf]` or inspect marks prefixed with `urm_` in the Performance panel. Local marks work when telemetry is blocked. Automatic Firebase network logging is disabled. Both builds load Firebase Performance asynchronously after a milestone and record that elapsed time. The site does not send custom labels containing user details, content, form values, IDs or URLs. Firebase's SDK uses installation identifiers and browser metadata. Firebase resolves page metadata asynchronously. The pnpm patch pins the SDK's page URL to the origin so that a navigation during SDK startup cannot attach a sermon path to a trace. After updating the SDK, run `pnpm --dir apps/web run build:prod` and `node apps/web/scripts/performance-privacy.cjs` with Chromium and WebKit installed. This test intercepts all requests locally and inspects the serialized trace after a simulated navigation. Avoid using real account details in diagnostic reports.

| Trace | Meaning |
|---|---|
| `urm_login_ready` | Login controls mounted, session check finished and no signed-in redirect pending. Excludes time spent with an identity provider. |
| `urm_upload_form` | The new-upload form has mounted. |
| `urm_upload_catalog` | Both categories and the default destination have resolved. |
| `urm_upload_publishing` | The provider mode check has returned. Check the outcome before interpreting it as available. |
| `urm_sermons_ready` | Search settled and Firestore verified the results and any applicable pending overlay. |
| `urm_series_ready` | The first scoped query has completed and the list or empty state has rendered. |
| `urm_upload_error`, `urm_sermons_error`, `urm_series_error` | The data required for the page could not be verified. |

Durations and phase metrics ending in `_ms` share a start time. Document visits start at navigation. Client visits start when the router begins changing routes. Subtract successive offsets only when one step depends on the other. The search key and client, initial hits and final verified rows distinguish authentication from search and Firestore. Upload defaults, categories and provider checks can overlap.

`js_count` counts completed same-origin JavaScript assets at the milestone. `js_transfer_kib` includes headers and can be zero for cached resources. It excludes later transfers. `category_source` and `destination_source` use 1 for an exact local cache hit, 2 for a published immutable Storage artifact, 3 for the existing bundle endpoint and 4 for direct Firestore recovery. Inspect individual samples for these codes. Their numerical average has no meaning.

## Backend

Compare end-to-end latency, pending time, user execution, startup duration, instance counts, requests and HTTP 5xx responses. Filter by service. Pending and startup overlap. Percentiles from different distributions cannot be added. Cloud Run's execution time excludes rendering, browser-to-region transit and other providers.

Use this query in [Logs Explorer](https://console.cloud.google.com/logs/query?project=urm-app-staging) with a narrow UTC time window around a browser sample.

```text
resource.type="cloud_run_revision"
resource.labels.service_name=("web-reads" OR "generatesecuredapikey" OR "createsubtitlebundle" OR "createlatestlistbundle" OR "createtopicbundle")
(log_id("run.googleapis.com/requests") OR log_id("run.googleapis.com/varlog/system") OR jsonPayload.event=("read_finished" OR "web_reads_ready"))
```

Check the request method, instance, latency, status and nearby startup events. Compare one naturally idle visit with repeat visits separately. A new browser context does not establish that the backend was at zero. A verified Storage hit should produce no bundle Function request. The search credential endpoint is still required for a real search. No protected records or search credentials are deployed to public Hosting.
