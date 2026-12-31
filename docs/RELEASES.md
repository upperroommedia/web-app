# Releases

`main` is the only long-lived branch. Every pull request targets it and is squash-merged.

| | Staging | Production |
| --- | --- | --- |
| Starts | every push to `main` | by hand: **Release to production** on `main` |
| Commit | the newest one on `main` | the newest one that qualifies, or one you name |
| Approval | none | a reviewer of the `temporal-production` environment |
| Workflow | `deploy-staging.yml` | `release-production.yml` |

Both call `deploy.yml`, so every staging deployment rehearses the production path.

Every merge reaches staging and may reach production with the next release. Put unfinished work behind a flag that is off by default.

## What a deployment does

[`scripts/release-parts.mjs`](../scripts/release-parts.mjs) lists the parts and the files that each one is built from. For each part, the deployment compares the commit that is live there with the commit to release. It deploys the parts whose files differ. It does not look at which push started it, so a cancelled, overtaken or failed run leaves nothing behind: the next run finds the difference and deploys it.

Parts go in this order: rules and indexes, Functions, kits, search, web app. The deployment stops at the first failure. It then reads the live state again, because a command that reports success is not proof.

Because rules go first, a rule that takes access away can break the web app that is still live. Release the code that no longer needs the access first, and the stricter rule afterwards.

### Released separately

- **Temporal workers**: [`scripts/temporal-worker-succession.mjs`](../ops/temporal/request-workers/README.md). The pipeline reads which build is live. It never replaces workers.
- **Staging search**: start `deploy-staging` with `search_release` inside a controlled release.
- **Cloud Run process-audio, the audio hosts and the browser fallback**: they have their own manual procedures. Each production plan says whether their files changed.

## Release to production

1. Open Actions, **Release to production**, **Run workflow** on `main`. Leave the commit empty for the newest one that qualifies.
2. Read the plan in the run summary. It lists each part, the commits since production and what is not included. Nothing has changed yet.
3. Approve the `temporal-production` environment, or reject it.

A commit qualifies when all of this is true:

- it is on `main`;
- the staging workflow finished a deployment of it;
- every staging part, workers and search included, ran that commit or one with the same files for that part;
- `temporal-application-validation` passed for it on `main`.

The release is refused, with the reason, when the production workers are older than the commit needs. Release the workers first. Search needs **include search**.

If production changes between the plan and the approval, the deployment stops before changing anything. Start a new release.

## The record of what is live

Each deployment writes a GitHub deployment with the task `release-record` on the commit. It holds the live commit of every part. The production plan reads the last one, because it has no access to Google before the approval.

After a release made outside this pipeline, such as a worker succession, update the record:

- Production: an operator runs `node scripts/release-deploy.mjs status --environment production --record`. This needs `gcloud` access to `urm-app` and a `gh` sign-in. It is also how the first record is written.
- Staging: start `deploy-staging`. It deploys what is missing and writes a new record.

`node scripts/release-deploy.mjs status --environment staging` only shows the live state.

## Go back

Start **Release to production** with the older commit and **allow rollback**. Functions, the email and image kits and the web app can go back, in reverse order. Rules, indexes, search and workers cannot: revert the change on `main` and release that commit. Workers have their own `rollback` command.

Only commits that were deployed to staging by this pipeline can be released again. To undo only the web app quickly, use the release history in the Firebase Hosting console. The next plan recognises the version that it restored.

To undo a change on staging, revert it on `main`.

## Urgent fix

Merge the fix to `main` and release. The release also contains everything that was merged before it. If some of that must not go out yet, revert it on `main` first, release, and merge it again afterwards. Workers and search must be current on staging for the fix to qualify.

## When a deployment fails

- **Staging**: fix the cause and merge, or start `deploy-staging` again. The failed run leaves the deployment lock behind. The next run removes it once that run has ended and Google reports no Functions operation or `web-reads` deployment in progress. It never removes a lock that belongs to anything else.
- **Production**: the parts before the failure are live and the web app is still the old one. The record shows this. Follow "Reconcile a retained failed operation" in [DEPLOY_GUARD.md](../ops/temporal/DEPLOY_GUARD.md) to remove the lock. Then start a new release: the same commit continues where it stopped, and an older one goes back.
- **A run shows as cancelled**: a newer push replaced it while it was waiting. The newer run deploys both.

## Checks

`durable-application` is the required check. It runs for every pull request, whatever it changes, and fails unless every planned job passed. The same workflow runs once for each commit on `main`, and a release needs that result.

The rules above are tested in [`scripts/tests/release.test.mjs`](../scripts/tests/release.test.mjs) and [`scripts/test-automation-policy.py`](../scripts/test-automation-policy.py).
