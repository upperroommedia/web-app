# Staging request workers

The Firestore outbox and Temporal Cloud retain ownership of dispatch and workflow state. A separate Eventarc creation event asks the private router to wake the roles needed for the job. The router validates the event against the live job and outbox, then queues short, deduplicated Cloud Tasks requests. No user data is sent to Cloud Tasks. Search and its coordinator can start concurrently. The media queue hosts the audio coordinator, FFmpeg and its activities. Direct YouTube uploads use the separate desktop queue described below. The previous renderer remains available to workflows already started on the legacy queue.

Each validated outbox event schedules an authenticated, deduplicated backlog check 20–30 seconds later. While work is active, the router schedules another check after 30–40 seconds. A complete, quiet publishing history with a single outstanding timer schedules a check just after the timer. Empty namespaces stop the chain. A separate half-hourly scheduler reconciles lost events and failed task chains. Completely missed hints can therefore take up to 30 minutes to recover. Keep the one-minute scheduler until a real scheduled check has invoked the router successfully. For a first release keep admission closed until both the authenticated backlog check and dispatcher recovery pass.

## Deployment

Use the staging release's verified role plans, immutable worker digest and actual release ID with `resources.cjs`. Generate separate Cloud Run v2 services from `worker(plan, releaseId, false)`. Pin each service to the same account, secret versions, provider sandbox and compute limits as that role. Do not deploy with public invocation. Give each role viewer access only on its own service to check native revision identity. The v1 execution record's compute group field is called `pool`. The `urm-http-` prefix identifies the actual service, and the UID and digest come from its native revision.

Use the inherited dispatcher identity for the router. Give it invoker on the role services, enqueuer on the generated wake queue and act-as on itself for OIDC. Give only the existing Eventarc and Scheduler identities invoker on the router. Use the generated trigger, queue and scheduler job, bound to the verified service URLs. Send authenticated POST /check to each worker before enabling. The media check converts and probes a synthetic 22-second file. POST /wake holds a request through polling, in-flight work and drain. Default idle drain is 12 seconds. Service request deadlines are one hour, Cloud Tasks delivery deadlines are 30 minutes. An expired delivery can cause another wake. Temporal owns activity retries and the existing application fences still apply.

## Transition and rollback

While native autoscaling is attached, both paths can start. Never leave this overlap as the normal configuration. Verify the current deployment versions, protected reviews, IAM, event delivery, scheduler runs and backlog visibility before detaching the current build's default scaling groups. Wait for the old pools to reach zero. Preserve the pool templates and previous deployment versions. Check the regional ephemeral disk quota before any media rollout. Staging can hold one full media workspace. Drain and release an old allocation before relying on the new one.

Before a pool-based successor or rollback, stop new admissions under the release guard, let service polls drain, ensure disk capacity is free and restore the exact recorded native compute bindings using the release plan. Verify queue types, build routing, timer and retry wakes before retiring the corresponding router. These additive services are tied to a completed staging release and refuse work after its release ID or compatibility build changes. The existing pool-based upgrade procedure requires the old bindings to be restored first.

Run `node --test ops/temporal/request-workers/router.test.cjs` for routing, deduplication and resource guards. Exercise WorkerWakeProbe with all six roles without a Firestore event, then verify workflow histories, job projections, search receipts, private invocation, drained polls and zero allocation on the previous pools.

## Direct YouTube on Moses

This is a staging-only extension of release 7052fd1b. Admission reads the current release and the separate `_control/directMoses` document in one transaction. Only an exact release match with media colocation enabled sends YouTube workflow, native activities and projections to `urm-moses-youtube`. The browser cannot select that queue. Workflow IDs, revision checks and Signal-With-Start remain unchanged. Running coordinators keep their original route. The queue is unversioned and exclusive to this host. Never attach another consumer or change its bundle while executions remain open.

Deploy the router with both `trigger` and `uploadTrigger` from resources.cjs. The latter listens for newly created upload sessions. It reads the trusted job and starts media only for a recent file awaiting source upload. The normal outbox event still wakes media if a large upload outlasts the initial poll. The job cannot process unconfirmed bytes. A YouTube session has no storage upload and produces no speculative media request.

### Desktop deployment

1. Use a private directory at ~/.local/share/urm-direct-staging, Node 22 as node, google-auth-library from the workspace lockfile and the digest pinned in run-moses.sh. Install run-moses.sh as run, both moses*.cjs files, fed.py and ops/process-audio-moses-staging/federation.py. Use desktop-env.cjs with the verified media service JSON on stdin to generate local.env. Prepare private scratch and federation directories. Use the approved staging renderer's Deno binary under bin and yt_dlp and yt_dlp_ejs packages under python. The downloader runs in guest mode.
2. Use a distinct local 3072-bit RSA key local.pem (mode 0600). Register only its public JWKS from fed.py jwks with the desktop-media provider in the staging Moses pool. Pin issuer, audience and exact subject from fed.py. Bind only that subject to workloadIdentityUser on the staging release media account. Generate external-account adc.json referencing /run/urm-identity/subject.jwt. Mount the staging Temporal worker secret version from the release as key (0600). Keep all credentials outside Git. Refresh the subject before run check. Verify the worker image, staging release, namespace and actual Firebase progress writes on a disposable draft.
3. Install the five user units, enable lingering and enable only the wake socket. Route exactly /internal/staging-youtube/wake on yt-moses-staging.upperroommedia.org to loopback port 18743 via the staging tunnel. Require the pinned Google OIDC audience and dispatcher account. Unsigned POST must return 401. The socket starts a short-lived verifier. A valid request starts a single systemd worker with a single named container. No credentials or sermon IDs arrive in the POST. The credential refresh timer runs only during worker execution.
4. Enable the route only on a complete, unlocked release by writing its releaseId to _control/directMoses. Verify an unpublished YouTube draft and a file draft. Check histories for queue, activity attempts and host identity. Stop only the staging wake socket, submit a test draft, observe the pending task, restore the socket and verify automatic completion. The scheduled backlog check covers both workflow and activity queues. It can take a minute or more after reconnect. The worker exits after 12.5 seconds without in-flight work. A due workflow timer can wake it again.
5. Before rollback or a successor, pause admissions and drain all desktop workflows, including delayed work, while the compatible consumer remains available. Remove the route only after drain. Restore the release-bound service configuration, remove the desktop binding when retired and resume under the release guard. Do not change a live execution's queue or start a second copy.

## Recovering cross-worker handoffs

For a multi-role orchestration job the router also submits one named Cloud Task to
`urm-follow-<build prefix>`. The task calls the private router's `/follow` endpoint
with an opaque job ID. The handler reads the trusted job, long-polls its Temporal
history and issues ordinary deduplicated wake hints for pending tasks. Quiet polls
also check for due intermediate activity retries. Observation ends on close, two
empty polls without an imminent retry, 250 pages or three minutes. Search batches, colocated file processing
and desktop acquisition do not need per-document observers. Scheduled backlog
recovery remains independent and handles missed events and later retries.

Provision `followQueue(binding)` separately from the wake queue. Grant the router
account Cloud Tasks Enqueuer on that queue and Cloud Run Invoker on its own service.
Verify both grants with a real test dispatch before admitting traffic. A queue IAM
change can take time to propagate. Look for successful follow enqueue and HTTP 204
on /follow, then check the workflow task wait in history. A 204 on /created alone
does not prove that a hint was enqueued. Keep both queues paused for disabled
production candidates. Preserve zero minimums and request billing.

To roll back observation, pause the follow queue and restore the previous pinned
router revision. Keep ordinary wake and scheduled recovery running for admitted
work. Drain or expire stale hints before retiring the observer queue and its IAM
bindings. This changes no workflow ownership or provider state.

## Verify a disabled generation

Generate a private manifest from the reviewed role plans. Its fields are
`projectId`, `buildId`, `image`, `releaseId` and `plans`. The plans array contains
the six outputs from `worker(plan, releaseId, false)`. Use the reviewed file
digest. The command uses the active gcloud account and prints a receipt
containing revision IDs, service and IAM etags, and plan digests.

```sh
node scripts/temporal-release.mjs check-request-workers \
  --manifest "$MANIFEST" --sha256 "$REVIEWED_SHA256"
```

The command checks all six services before sending private read-only runtime
checks. It rechecks service and IAM versions after the probes. A missing or
failed latest revision blocks the generation even when the previous revision
still serves traffic. A disabled receipt grants no authority to poll, change
routes, open admissions or promote production. Recheck the serving revisions
after any change to startup arguments, credentials or enablement.

A staging service whose build differs from the application compatibility
checkpoint additionally requires a matching private generation binding.
Registration authority expires. Keep the original release, desktop binding,
dispatcher and existing wake queue intact. During a handoff the router uses
`REQUEST_ACTIVE_BUILD` for new events and reconciles both the parent and
successor. On rollback retain the successor in `REQUEST_DRAIN_BUILD` while it
has pinned work. Never delete a pinned deployment to clear a review.

## Rehearse routing locally

```sh
node scripts/rehearse-request-worker-routes.mjs "$OLD_BUILD" "$NEW_BUILD"
```

This starts an isolated Temporal development server with synthetic activities.
It injects a lost response, resumes with compare-and-set, exercises the six
role queues and rolls back while workflows remain pinned on each generation.
Use the separate Firebase integration suite for application effects. This drill
does not change Cloud Run, authorize a live switch or test the public domain.

Before a live handoff, check the protected workflow inventory, ownership of
active provider locks, outstanding work, both wake paths and dispatcher
identity under the release operation lock. A committed session can leave
reusable lock documents. An active session with missing or foreign locks
requires investigation. Never recreate locks on top of another session.

### Dispatcher deadlines

Keep the two primary Firestore dispatch triggers. Install the two production or four staging
written-event triggers from `router(...).dispatchTriggers` on the private router.
The router reads current documents, coalesces deadlines on the existing follow
queue and queries only for due work at delivery. Acknowledged leases do not
invoke the dispatcher. Late events cannot restore a superseded deadline.
The dispatcher still owns every lease, authorization check and Temporal send.

The router identity needs only `cloudscheduler.jobs.run` in addition to
its existing grants for this recovery path. The project-level permission can
run other schedules too. Use a single-permission custom role. The code
derives the job ID from the pinned build in production and the bound dispatcher account in staging. Never accept a job URL,
principal or schedule from an event. Check the job URL, OIDC audience and
service account before enabling. Confirm a real authenticated recovery and
follow-up before moving the independent sweep to minutes 15 and 45. Restore
the every-minute sweep before rolling back the router or its grants. Alert on
`dispatch-recovery-failed` and repeated due checks with no progress. Staging
settlement work also receives deadline checks until the queue has drained.

### Wake queue isolation

Before activating the router, create the seven queues returned by
`roleWakeQueues(REQUEST_PROJECT, REQUEST_BUILD)` in us-central1. Grant the router identity
`roles/cloudtasks.enqueuer` on each queue. Verify the queue settings and
bindings before changing traffic. The router build owns these queues through
worker rollovers. Search confirmations can hold requests for minutes, so
search backoff must never delay media, publishing, or control work. Leave
the shared queue available for in-flight tasks and rollback. Keep the observer queue separate. Production preparation leaves all queues paused and empty. Verify private OIDC invocation, deadline delivery and scheduler authentication before opening admission. Never install simulator review or settlement triggers in production.

### Initial production handoff

Use the release controller from the same reviewed checkout as the runtime.
Run `node scripts/rehearse-request-bootstrap.mjs` and both routing drills first.
The bootstrap drill runs the real bundle workflow on a temporary local Temporal
server with synthetic activities. It neither touches production nor proves that
provider credentials work.

The release descriptor binds `requestSnapshot` and `requestSnapshotSHA256`.
The file contains the existing disabled preflight object under `snapshot`,
numeric secret versions as strings under `versions`, and `classic`. Pin the
production site’s previous live version in `classic.previousVersion`. Pin the
Vite preview and a read-only maintenance page under `classic` and
`classic.maintenance` respectively. Each has a commit, a full version resource
name and the SHA-256 of its uncompressed index.html under `indexSHA256`.
Keep both versions available through recovery. Check the preview responses on
all four paths. Include the snapshot digest in the human-reviewed promotion
report. Any changed worker build or preview needs fresh evidence.

Before freeze verify the IAM bindings, all disabled revisions and queues, and
the fallback website. Preserve the existing legacy grace and drain. During
workers-ready, the controller holds the operation lock, registers empty queues,
journals each service revision before sending, then sets all six native routes
with conflict tokens. Resume an interrupted operation using its original ID.
An ambiguous attempt with no matching live target needs operator investigation.
Do not remove the journal or create a second operation to retry a write.

After ownership and backend verification, bootstrap-bundles sends two bounded
authenticated POST requests. Only the pinned controls and orchestration
services can accept /bootstrap. The request contains no job selection. Each
activity checks the operation and matches the release-derived job and workflow.
The normal dispatcher and normal wake paths stay closed. A paused bootstrap
has a 15-minute authority window and never installs a polling schedule.

After verifying the new Hosting version on web.app, migrate the custom domain.
Check the production wake triggers, nine running queues, dispatcher recovery,
Moses wake, offline recovery, search and zero minimums before the read-only
smoke. Record these checks against the current control revision and exact
snapshot digest. The open action atomically binds the Moses route and completes
the request release. Keep App Hosting automatic rollouts disabled.

For an incident after promotion use pause, rollback-ui, restore-reviewed-ui
and a new read-only smoke before open. Rollback publishes the reviewed
maintenance page while preserving Temporal ownership and existing workflow
histories. Do not direct old mutations to the legacy backend after migration.

## Replace the workers of a live release

Use `scripts/temporal-worker-succession.mjs` for every worker build after the
one that opened the release, in production and in staging. Admission stays open
and no work is paused. The release documents, the dispatcher and router names,
queues, triggers and schedules do not change. Each build has its own six role
services and its own record in `_control/requestWorkers-<commit>`. The current
arrangement is in `_control/requestWorkerFleet`.

A run stays on the build it started on until it reaches a point where it
continues as new. The router therefore watches every build that is not retired,
and wakes the one that a run is pinned to. Two older builds may drain at the
same time. The next succession is refused until one of them is retired. The first
record of an environment also takes in every build that its router already watches.
Such a build may run another image in one role. Its record then names the image of
each role. It can finish its work and be retired, but work cannot return to it
(`BUILD_HAS_MIXED_IMAGES`).

### Before you start

1. Build the image from a clean commit on the target branch. Check out that
   commit, install, and build the workspace packages. Run every command from it.
2. Have a clean checkout, installed and built the same way, of each build that
   is still running, and of the release's first build. The YouTube computer
   keeps the first build for the whole release.
3. Sign in to gcloud and its application default credentials as a release
   operator. The account needs to manage Cloud Run services and their IAM, act
   as the role accounts, invoke the role services, read
   `TEMPORAL_OPERATOR_API_KEY`, and write the control documents. The key needs
   write access to the namespace.
4. The router and the dispatcher must send 100% of their traffic to `LATEST`, and
   not to a named revision. Every command checks this first and otherwise stops
   with `TRAFFIC_PINNED`, because a new revision would get no requests. Set it with
   `gcloud run services update-traffic <service> --project=<project> --region=us-central1 --to-latest`.
   If `latestReadyRevision` is not the one that serves now, this also deploys it.
   A command writes nothing if traffic was pinned before it started. If it is pinned
   while a command runs, earlier steps of that command are already done. Either way,
   set it back and repeat the same command, also after routes have moved.
5. Write the configuration. It holds no secret values.

```json
{
  "projectId": "urm-app",
  "releaseId": "<release id>",
  "to": "<new commit>",
  "image": "us-central1-docker.pkg.dev/urm-app/urm-temporal/worker@sha256:<digest>",
  "anchors": { "router": "<commit in the router's name>", "dispatcher": "<commit in the dispatcher's name>" },
  "trees": { "<running commit>": "/path/to/its/checkout" },
  "accepted": [],
  "secretVersions": { "<secret name>": "<number>" }
}
```

In production, `secretVersions` has the content of `versions` in the release's
request snapshot and also `FUNCTIONS_SENTRY_DSN`. Staging copies its running
services instead, and accepts only `FUNCTIONS_SENTRY_DSN` here, which is optional.

`TEMPORAL_WORKER_API_KEY` is the exception: workers, router and dispatcher read its
newest version, because the key expires and is renewed without a release. A switch
moves the router and dispatcher to it. Never disable an older version before every
service that still names it is gone.

The Cloud Run job `temporal-key-renewal` checks both keys on the third of every month
and replaces a key with less than 120 days left. Both keys must work against Temporal
each time. A failure becomes a Sentry error in the functions project, and Sentry also
raises an alert when the monthly check-in `temporal-key-renewal` stays away. `ops/temporal/key-renewal/setup.sh <project>` creates or updates
it. The YouTube computer runs `newest-key.py` before each start, as
`ExecStartPre=-/usr/bin/python3 %h/.local/share/urm-direct-<environment>/newest-key.py <project>`,
and keeps its current key when that fails. To undo a bad key, add the last good one
again as a new version; disabling the bad version does not bring the previous one back.

### Failure reports

A new build sends its failures to the Sentry project of the functions, through
`FUNCTIONS_SENTRY_DSN`. The first build never did, and its accounts cannot read that
secret. Granting this is a step of the release that an administrator decides on. No
command here does it: `check` and `begin` stop with `SECRET_ACCESS_MISSING` and print
what is missing, for this and for every other secret. Once for each project, before
`check`:

```sh
P=urm-app; S=FUNCTIONS_SENTRY_DSN; B=<active build, first 12 characters>
gcloud secrets versions list $S --project=$P --filter=state=ENABLED   # the number for secretVersions
for role in orchestration controls media images search email; do
  account=$(gcloud run services describe urm-http-$role-$B --project=$P --region=us-central1 --format='value(spec.template.spec.serviceAccountName)')
  gcloud secrets add-iam-policy-binding $S --project=$P --member=serviceAccount:$account --role=roles/secretmanager.secretAccessor
done
```

To undo it, run the same with `remove-iam-policy-binding`, but **only after every
build that has the setting is abandoned or retired**. Cloud Run reads the secret each
time an instance starts. Without the grant, or when the pinned version is disabled or
destroyed, it starts no instance of that build. To stop the reports of a running
build, disable the key in Sentry instead.

Anything else that is wrong with the value cannot stop a worker. An empty or malformed
one turns reporting off, and the worker logs `"stage":"reporting","enabled":false`.
When Sentry does not answer, a response waits at most a few seconds for it. Going back
to a build without the setting needs nothing: its services are not changed.

### Steps

Choose one UUID for the deployment and keep it. Repeat a command that stopped:
it continues where it was. A process that was killed holds its lease for up to
five minutes.

```sh
node scripts/temporal-worker-succession.mjs check    --config c.json
node scripts/temporal-worker-succession.mjs begin    --config c.json --operation <uuid> --apply
node scripts/temporal-worker-succession.mjs prepare  --config c.json --apply
node scripts/temporal-worker-succession.mjs register --config c.json --apply
node scripts/temporal-worker-succession.mjs switch   --config c.json --apply
node scripts/temporal-worker-succession.mjs status   --config c.json
```

`check` compares the old and new source trees: queue names, the inputs of each
workflow, which are also what a run hands over when it continues as new, and the
inputs and results of activities, signals, queries and updates. It refuses every
difference, also one that is probably harmless, and prints the old and new shape.
Decide whether a run or message from either build still works. Then add the exact
name, including its last part, to `accepted`. A removed activity or message can
never be accepted. `opaque` lists shapes with a field that has no type to compare;
look at those by hand when their code changed. It reads sources, so old build
output in a checkout cannot hide a change.

**`check` does not look at the format of Firestore documents.** Both builds read and
write the same ones during a succession, and after a rollback the old build reads
what the new one wrote. When a build changes a document, check that by hand.

`begin` writes only the record. `prepare` creates the six private services with
polling off. `register` turns polling on for registration, while
no route points at them. `switch` first makes the router watch both builds, then
moves the Temporal versions one role at a time, controls and orchestration last,
and finally moves the dispatcher. For a new build it always sets the dispatcher to
8 requests at a time and 60 seconds (`dispatcherLimits`), whatever the running one
has, and refuses any other result. A rollback gives back the limits that the old
build ran with.

Approve a publishing repair only when `status` shows its own run on the new
build. A run that waits for approval moves only when it next wakes. If it is
approved while it is still on the old build, that build starts the repair, and
the move in the middle can cost a second approval.

### Go back

**Do not roll back while a publishing repair runs, unless leaving it running is
worse.** `status` and `plan-rollback` list such repairs and how many writes are
done. A repair with hundreds of writes takes from half an hour to several hours.
A rollback in the middle never leaves a write half done. But the repair moves to
the old build after its next write, and stops with its lists locked at the first
write that build cannot do. It then needs the newer build back, and possibly a
second approval by an administrator. A new `switch` during a repair also moves it
to another build. Wait for the repair before `retire` too; it is refused until then.

As long as no route has moved, use `abandon --apply`, also when `switch` has
started. It gives the router back exactly the program and variables it had, and
deletes only the new services. That commit cannot be deployed again; use a new
one. Until a route has moved, `rollback` answers `NOTHING_MOVED`.

After a route has moved, `abandon` answers `WRONG_PHASE` and changes nothing. Use
`plan-rollback --build <old commit>` and then
`rollback --build <old commit> --operation <new uuid> --apply`. New work returns
to the old build. Runs that already reached the new build stay there and finish,
or return at their next continuation. The plan lists

- `waiting`: runs that would wait, because the target lacks something they need;
- `repairs`: publishing repairs, with what would happen to each;
- `differences`: other values that a run could carry in a changed shape.

A rollback does not hold back new jobs that only the newer build understands, such
as a search rebuild (`SearchRebuild`). Whichever build is current, such a job is
accepted and its run starts, but the old build cannot execute it. Temporal keeps
retrying its first step. The job shows no progress and nothing is lost: the run
starts properly once the newer build is current again. A cancellation waits just
as long. So start no search rebuild while an older build is current.

If any of the lists is not empty, the rollback also needs
`--acknowledge-waiting <digest>` from that plan. Use `rollback` with the newer
commit to go forward again. It makes the same plan for that direction.

Both commands wait a minute when they replace an interrupted one, so that
nothing it sent can still arrive.

`switch`, `rollback`, `abandon` and `retire` always install the router's program
together with its variables. They send the router one real recovery check and
need its answer before they move a route, delete a service or report success.
`ROUTER_NOT_WORKING` means that waiting work would not be found. Read the
router's log, then repeat the command, or go back as described here.
`REVISION_NOT_READY` means that Cloud Run could not start a revision in six
attempts. The earlier revision keeps serving. Repeat the same command, whichever
it was: it makes six more attempts under new names.
`SERVICE_DRIFT` means that a service is not as this operation left it. If a command was
cut off shortly before, its last change may have arrived late. Repeat the command.
If `rollback` keeps giving this answer, start it again with a new operation id.
For any other cause, find out who changed the service before you go on.

### Retire the old build

`assess --build <commit>` shows each reason to keep a build. It is eligible only
when no open run is pinned to it, no activity runs on it, no role routes to it,
nothing is queued for it, and Temporal reports every role as drained after the
last route change. A status that is unknown or out of date counts as a reason.
After a switch that stopped half-way, some roles never sent the build any work,
so Temporal has no drain to report. Such a role counts only when the fleet record
(`routed`) and Temporal both say so, and nothing polls for it.

The first succession of an environment can leave three builds draining, because it
takes in the two that the router already watched. The next one is then refused until
two are retired. Retire the oldest first and one at a time, each with its own new
operation id. Keep the build that was replaced last until no one wants to go back.

`assess` is the only proof that a build is empty. A service that has been quiet for a
day is a hint and not a proof. There is no fixed time for it:

- A run that waits for a person looks every 5 minutes, and a run that waits for a
  provider looks after 1, 2, 4 and at most 24 hours. At that point it continues on the
  new build. Allow a day after the last switch, also after a practised rollback.
- Temporal then needs some minutes to report the build as drained.
- A run that keeps retrying an activity, or that an older program left waiting
  without a timer, can stay longer. `assess` names it. Finish or resume that publish
  in the app. Do not end the run in Temporal to get past this.

```sh
node scripts/temporal-worker-succession.mjs retire --config c.json --build <commit> --operation <new uuid> --apply
```

It stops the wakes, waits until no worker of that build polls, checks again, and
only then deletes the six services. If work appeared in between, it restores the
wakes and deletes nothing. `abandon --apply` does the same for a retirement that
has not yet deleted anything. After it, this build cannot be used again.

### Pause and other release commands

An emergency `pause`, and `resume`, `rollback-ui` and `restore-reviewed-ui`, work
during a succession. Every other release command waits until it has finished.
Nothing here gives work back to the legacy writers.

### Rehearse

`scripts/rehearse-worker-succession.mjs` runs both real builds against a local
Temporal server and the Firebase emulators, with a publish that is stuck on the
old build. Its header shows the command. Do a staging succession before each
production one.
