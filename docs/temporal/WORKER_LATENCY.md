# Staging worker startup and queue latency

## Measured baseline

On 27 December 2026 the active worker build was `44e714d2`. The initial Temporal Cloud sample covered 99 staging runs started since 25 December, including six release probes. Business timings below exclude probes. For each completed Activity, compare its scheduled, started and closed events. For a first Workflow Task use scheduled to started. Inspect retry attempts separately. A long wait for a worker can dwarf execution.

| Pool | Observation | Effect on users |
| --- | --- | --- |
| Orchestration | One upload waited 42.3 s for its first Workflow Task. Warm sticky tasks typically waited about 10 ms. | This is the first process a new serverless workflow needs. |
| Controls | Media preparation waited 78.7 s on that upload. Resolving a bundle waited up to 76.2 s. Beginning a job waited up to 95.5 s. | A routine Firestore read or write could cause an entire additional pool startup. |
| Media | Acquisition waited another 78.9 s on the same upload. Across two acquisitions, actual execution ranged from about 3 to 61 s. | Measure acquisition separately from queueing and waiting for the renderer. |
| Search | 72 document sync attempts had a median wait of 16.7 s. Finishing a superseded item on controls waited up to 84.4 s. | Newer document revisions can supersede work while workers start. |
| Email | Two delivery attempts waited up to 78.5 s. | Successful delivery already uses only the email Activity pool after orchestration. |
| Images | Only a release probe appeared in this sample. | Use native ingest and delete tests for routing. Obtain real timings after release. |

For the sampled upload, Cloud Audit Logs showed scale requests within about a second of demand. Most of the wait followed the scale request. The original logs did not separate Cloud Run provisioning from process initialization. In an independent subtitles recovery on the old build, orchestration and controls each took about 79 seconds to start before roughly four seconds of useful work.

Six open publishing reviews needed human decisions. The sample had 115 evidence compilations with a median wait of 77.5 s and median runtime of 0.71 s. Rechecking unchanging evidence hourly woke both orchestration and controls. A review must never retry a provider mutation just because a worker started.

## Worker responsibilities

- Orchestration owns Workflow Tasks. For ordinary staging requests it also runs job start and success projections, account validation, publishing plan reads, publishing audio observation and latest-bundle resolution. These use the same authorization, validation and durable store as before.
- Media owns acquisition, merge and the coordinator's normal Firestore work. Signal-With-Start admits later revisions. Close idle staging coordinators after 30 seconds so expiration occurs before the 180-second scale-down window. Publishing can observe the exact job and artifact revision without loading the renderer.
- Search confirms pages and records supersession and backfill success locally. Images reads disposition and records successful completion locally. Email owns delivery. The four specialist pools retain their own credentials, capacity limits and failure boundaries. A fully cold specialist request still needs orchestration and the specialist pool.
- Controls retains independent slots for cancellation, draining, failure, review and repair. Prior routes remain registered. Audio implementation and clients are initialized on demand. Settled reviews recheck after 1, 2, 4, 8, 16 and then 24 hours without changes. New evidence or a resume signal interrupts the wait. Pending compiler pages continue processing. A deployment change can rotate a waiting workflow without approving it.
- A bundle coordinator which receives a new signal while its previous Activity fails consults the authoritative current job again. It never treats cancellation as a new request. Previously accepted generations and duplicate signals must not regenerate an old bundle.

The worker uses [Temporal version markers](https://docs.temporal.io/develop/typescript/versioning) for routing changes. Keep decisions in workflow history. Replay may use a synthetic queue name. Keep the previous Activities available while old histories are active.

## Matched startup measurements

For 112 matched starts on 27 December through 19:53 UTC, deduplicate the Cloud Audit Log scale requests by pool and timestamp, then match each request for one instance to the next startup log before scale-down. These counts include probes. The local columns compare the old staging image with the candidate built from `0704ed4d` in three fresh network-isolated Docker containers per role and image, using the staging sandbox configuration and inert search credentials. Compare medians for loading the entrypoint and constructing the role's Activities. These timings exclude provisioning, live preflight, SDK connections and polling.

| Role | Hosted starts | Old scale request to startup | Local code and registration | Resident memory |
| --- | ---: | ---: | ---: | ---: |
| Orchestration | 49 | 75.9 s | 1,262 → 974 ms | 202 → 169 MiB |
| Controls | 44 | 77.6 s | 1,270 → 984 ms | 202 → 168 MiB |
| Media | 5 | 77.9 s | 1,269 → 1,109 ms | 202 → 190 MiB |
| Search | 7 | 76.9 s | 1,255 → 940 ms | 202 → 154 MiB |
| Images | 3 | 56.7 s | 1,270 → 939 ms | 202 → 153 MiB |
| Email | 4 | 67.9 s | 1,278 → 957 ms | 202 → 155 MiB |

All six role factories retained their previous Activity names. The measured local improvement was under half a second for every role. Skipping a serial pool startup has a much larger potential impact. Only a hosted test of the signed release can measure that end to end.

## Release and verification

1. Build the worker and workflow bundle together. Run the isolated worker suites, then the emulator-backed integration suite with the dedicated test configuration. Replay recent staging histories including every open review. The routing test exercises eleven workflows without a controls poller.
2. Follow the signed staging release process. Verify the new search, images and media registrations before routing new workflows to the new orchestration build. Preserve the independent controls queue, pinned predecessors and their recovery paths. On rollback, stop routing new work to the new orchestration version first and retain compatible Activity workers until their users have drained.
3. Keep all [Temporal Cloud autoscaling](https://docs.temporal.io/production-deployment/worker-deployments/serverless-workers/cloud-run) minimums at zero. Verify actual worker counts after idle periods. A manual count of one during execution is an autoscaler action. Do not add warm-up calls or periodic synthetic work.
4. Submit a fresh staging upload from zero and a second upload while warm. Check the same for a bundle and a publishing job. Compare first Workflow Task wait, each Activity wait and runtime, and total time to the visible result. Verify one terminal result per revision and no controls wake for normal processing. Exercise cancellation and review separately.
5. In Cloud Logging filter by project, worker pool and time window. Compare the first scale-up request with the existing startup witness, the new process milestones and the actual Temporal started events.

```text
protoPayload.methodName:"UpdateWorkerPool" OR
jsonPayload.event="temporal_worker_started" OR
jsonPayload.event="temporal_worker_startup_timing" OR
jsonPayload.event="temporal_activity_queue_wait"
```

Startup milestones are cumulative milliseconds from process start. Subtract adjacent marks to isolate imports, bundle verification, connections, identity, Activity construction, preflight and SDK worker creation. Queue logs cover attempts waiting at least five seconds from the current attempt's schedule time. They contain no inputs, user identifiers, URLs or credentials. The original signed startup witness remains unchanged.

## One cold pool for staging audio

The previous hosted upload waited 36.07 seconds for the first Workflow Task and 69.86 seconds for the first media Activity. On an already running pair of workers, the same 22-second file took 4.94 seconds to process. A specialist queue still has to start if the coordinator can only run on orchestration.

Staging Cloud Run media workers now register Workflow and Activity pollers on `urm-media`. The coordinator uses the same pinned bundle, workflow ID, request IDs and Signal-With-Start protocol. The SDK gives Workflow Tasks separate slots from the long-running Activities. No worker needs to be kept alive. Search, publishing and other workflows keep independent scheduling, and production, traditional and restored media workers retain their previous roles.

Open the route only after the current release has verified the media workflow registration, Activity registration, autoscaler with minimum zero and exact workflow bundle. The release control field `mediaWorkflowReleaseId` must match the current release. Deploying admission code first is safe. A missing or stale capability selects the previous orchestration path. To roll back, revoke the capability in the guarded release transition before retiring the media workflow poller. Retain the compatible worker for admitted outbox records and existing runs, including timers and retries, until they drain. A duplicate signal cannot move an existing execution to another queue.

For a cold measurement, confirm both pool counts are zero before uploading, then inspect the first Workflow Task queue and every Activity queue in history. The staging search index may wake orchestration independently. Compare actual times from admission to completed audio, excluding browser transfer. Repeat with the same file while media is still running. Confirm replay, operator review continuity and a return to zero.
