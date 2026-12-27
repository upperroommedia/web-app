# Staging worker service accounts

The service account limit is shared by every workload in `urm-app-staging`. Previously a full six-role deployment created twelve accounts plus three when dispatch was provisioned. Old versions kept their accounts after their pools went idle. A zero instance count controls compute cost. It does not release IAM quota.

## Allocation

| Component | Identities | Lifetime |
| --- | ---: | --- |
| Orchestration, controls, email, images, search | 10 | One runner and one scaler per role across versions |
| Dispatcher | 3 | Separate runner, Eventarc caller and Scheduler caller across versions |
| Media | 2 per retained build | Dedicated runner and scaler until media recovery and workflow history no longer depend on that build |

A rollout with one retained media build needs 15 Temporal service accounts. A second media build brings that to 17. Historical accounts, Firebase, deployment automation, Moses and other services count separately. The project quota is read live.

The reviewed staging accounts keep their existing names. Their suffix records the cohort that originally provisioned them. The controller checks the Google-assigned numeric ID, project, enabled state, display name and creation marker before reuse. It checks for user-managed keys during identity preparation. An account recreated with the same name fails verification. The eight existing non-media custom roles also retain their exact permissions and markers. Neither a missing identity nor a permission mismatch authorizes replacement or a broader grant.

Pool names, source commits, image digests, deployment versions, queue bindings, revision UIDs and wake proofs stay specific to each rollout. Scalers remain separate from runners. Use resource-level grants for the intended pool. A dispatcher service has its own token audience and explicit invoker grants. Keep minimum instances at zero. Use Temporal backlog, Eventarc delivery and bounded outbox reconciliation for recovery.

The media acquisition store checks the preparing build against the caller. Sharing that runner would remove a recovery safeguard. Keep the media pair isolated until a separately reviewed authorization mechanism replaces that check.

## Prepare and inspect

Run the following from the repository root with a staging operator login. It only reads Cloud Quotas and IAM and groups the allocation by original suffix.

```sh
node scripts/temporal-staging-inventory.mjs
```

Build new staging role bindings with `serverlessResourceNames(buildId, role)` and use `stagingDispatchResourceNames(buildId)` plus the pinned key version for dispatch. The old per-build generators are for replaying earlier descriptors. Only complete sets are accepted. See [the pinned staging identities](../../scripts/temporal-staging-identities.mjs).

Before a new allocation the controller enumerates every page, including disabled accounts, checks the 13 long-lived identities for the requested full fleet and budgets both missing media accounts together. It reserves five extra slots for emergency provisioning. Existing operations with a possible write still reconcile their original acknowledgement. The quota check is a preflight. IAM remains authoritative if another actor allocates a slot concurrently.

## Retire obsolete versions

Review retained versions at each release. The inventory is an allocation report. It cannot authorize deletion.

1. Preserve the fixed accounts and the current, ramping and rollback builds. Check Temporal for pinned, pending and replayable work, drainage status, queue backlog and attached compute. A scaled-down pool can still wake.
2. Check every region and all service, revision, worker pool, recovery job, trigger, scheduler and function references. Check media acquisition records, open operations, IAM and key ownership, and recent use. Keep a pair together if either member is referenced or evidence is incomplete.
3. Record the exact project, account emails, numeric IDs and dependencies for review. Obtain approval covering those accounts. Disable approved accounts first and watch for unexpected use. Re-enable by original identity if needed.
4. Revalidate every ID and dependency before deletion. Remove only grants tied to the retired principals. Re-run the inventory and compare the remaining IDs against the approved change. Preserve release evidence and never repurpose an old account for another role.

[Temporal's Cloud Run integration](https://docs.temporal.io/production-deployment/worker-deployments/serverless-workers/cloud-run) describes the separate scaler identity and queue-driven scaling. [Worker Versioning](https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning) explains pinned executions. Google documents [worker pool service identity](https://docs.cloud.google.com/run/docs/configuring/workerpools/service-identity) and [disabling service accounts before deletion](https://docs.cloud.google.com/iam/docs/service-accounts-disable-enable).
