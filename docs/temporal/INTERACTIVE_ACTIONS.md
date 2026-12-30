# Interactive actions and background work

## What runs when

The staging entry point is `submitDurableJob`. It verifies the actor, canonicalizes the input and checks the release controls. For a local save it commits the document, activity, generation and retry receipt together. For an external operation it records the intent and dispatches work. A client cannot select a completed job state. The same request ID and payload recover the original receipt.

| User action | Current execution | What the UI should show |
|---|---|---|
| Search, filters, playback, picking artwork, unsaved edits | UI state and scoped reads | Respond immediately. Keep the previous view available while refreshing. |
| Create a local Series or List | One authenticated transaction when the normalized request explicitly skips Subsplash | Show saving, then display the verified draft once. It can be selected on Upload. |
| Edit a local draft Series or an unlinked root List | Same transaction when the server checks the current document and its owner or role | Show the existing record while saving. A failed refresh can retry the read without repeating the save. |
| Edit linked metadata, publish, unpublish, change membership, reorder, reconcile, sync metadata | Temporal | Show the requested change as pending. Confirm each destination from its own result. A local record cannot establish external publication. |
| Upload media, download from YouTube, transcode, ingest images, retry authentication | Transfer and durable processing | Distinguish local selection, transfer progress, accepted work, processing and readiness. Leaving during file transfer may interrupt it. |
| Delete media, series, lists or images | Durable cleanup and reconciliation | Disable duplicate submissions. Keep a recoverable status until all effects are known. |
| Invitations, claims, role changes, speaker resolution and mutation | Durable account, identity and provider work | Wait for authoritative permissions and identity changes. Avoid granting access from a pending result. |
| Indexing, catalog generation, email, backfills, maintenance and orphan review | Durable background work | Keep these off the page load path. Surface failures to the appropriate operator. |

The table distinguishes existing routing from the recommended feedback for each action. The current change covers draft saves, completion feedback, Series visibility and queued Series deletion. The Series page follows the submitted delete by ID, marks a pending row on return and keeps other rows usable. It does not rewrite all of the other screens.

## Decision rules

1. Use local UI state for reversible input. If an optimistic update fails, restore the last confirmed state and preserve the user's edits.
2. For a small local mutation, verify authorization and read all relevant records inside the server operation. Use a [Firestore transaction](https://firebase.google.com/docs/firestore/manage-data/transactions) for the write and the retry receipt. Keep provider calls out of transaction callbacks, which may rerun.
3. If an action also requires an external effect, record the desired change and its work request atomically. Keep confirmed publication, permissions, and destructive results separate from the desired state. A network timeout leaves the outcome unknown until the original receipt is checked.
4. Prefer one bounded listener shared by consumers. For an individual submitted operation, follow its exact ID. A different job on the same entity cannot confirm it.
5. Keep all minimum counts at zero. Investigate queue wait separately from activity execution with [Temporal worker health](https://docs.temporal.io/cloud/worker-health) and compare with Cloud Run startup events. Additional capacity is useful when a running queue is saturated. It cannot remove a sequential wake-up dependency between two idle pools.

## Staging evidence

On December 27, 2026, the first Series create reached Temporal at 06:12:18 UTC. The first workflow task started at 06:13:14, and its first activity started at 06:14:33. The Series write finished at 06:14:36. A second create reached Temporal at 06:13:16 and finished at the same time. Both writes succeeded. The previous UI attached the listener to the dialog and read the list once. A closed dialog could leave the empty state visible indefinitely.

For a new local draft, verify one canonical record, one succeeded activity and no corresponding outbox dispatch. Retry the same request, then test a different payload with the same request ID. For a linked edit, check that the previous local record stays intact until the workflow settles. The tests live in `functions/src/temporal/admission.integration.test.ts` and `apps/web/tests/player-clear-on-upload.spec.ts`.

### Hosted verification on December 27

The hosted staging test created one empty draft in 2.27 seconds from click to visible row, including a 1.83 second callable POST. Firestore confirmed one document and one completed job at the same commit time with no dispatch. A reload showed exactly one matching row. This was one warm request.

The subsequent delete waited 33 seconds for the workflow worker and 96 seconds for the controls worker. The local deletion finished in about two seconds. Its success step was recorded before validation rejected the deletion count, so the workflow reported a failure even though the draft was gone. Check the actual record and provider evidence before resubmitting any such request.

The job store validates each additional publishing summary against its action and scalar type. The cases in `packages/orchestration/src/job-store.test.ts` exercise a successful step followed by the result and final status. This fix needs to be in the running worker image. Deploying Hosting or a callable alone does not update a worker or rewrite prior workflow history.
