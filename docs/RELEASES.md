# Releases

`main` is the only long-lived branch. Every pull request targets it and is squash-merged.

| | Staging | Production |
| --- | --- | --- |
| Starts | every push to `main` | by hand: **Release to production** on `main` |
| Commit | the newest one on `main` | the newest one that qualifies, or one you name |
| Approval | none | a reviewer of the `temporal-production` environment |
| Workflow | `deploy-staging.yml` | `release-production.yml` |

Both call `deploy.yml`, so every staging deployment rehearses the production path.

Every merge reaches staging, except for its worker changes (see below), and may reach production with the next release. Put unfinished work behind a flag that is off by default.

## What a deployment does

[`scripts/release-parts.mjs`](../scripts/release-parts.mjs) lists the parts and the files that each one is built from. For each part, the deployment compares the commit that is live there with the commit to release. It deploys the parts whose files differ. It does not look at which push started it, so a cancelled, overtaken or failed run leaves nothing behind: the next run finds the difference and deploys it.

Parts go in this order: rules and indexes, Functions, kits, search, web app. The four Functions codebases go out in one command, side by side. The deployment stops at the first failure. It then reads the live state again, because a command that reports success is not proof.

Because rules go first, a rule that takes access away can break the web app that is still live. Release the code that no longer needs the access first, and the stricter rule afterwards.

### Functions that appear, disappear or start to retry

Before the first part takes the deployment lock, the run builds each Functions codebase and kit that it will deploy. It then compares the functions in the source with the live ones, as the Firebase CLI would. The run summary and the production plan list every function that is new, deleted or newly retried after a failure. The same comparison runs again just before each part.

The Firebase CLI refuses such changes in a workflow unless it gets `--force`, which approves everything at once, deletions included. The run therefore passes `--force` only for a new retry or a reviewed deletion. It stops before anything is submitted, and without leaving a lock, when:

- a live function is missing from the source and is not on the `retired` list in [`scripts/release-functions.mjs`](../scripts/release-functions.mjs). Add it there in the pull request that removes the function;
- a function asks for minimum instances, moves to another generation or has settings that cannot be read;
- the Google permissions of a kit change, or a codebase gets its first event or its first Storage event. An administrator then deploys it once;
- on production, the change is not one that the approved plan showed.

### Permissions

In the same step, the run asks Google whether its account may do everything that the planned parts need, and whether the needed APIs are on. [`scripts/release-permissions.mjs`](../scripts/release-permissions.mjs) has the list. A missing permission stops the run before it changes anything or takes the lock, and the message names it. The release account cannot turn on an API or give a function access to a new secret. An administrator does that before the release.

`firebase deploy --dry-run` with the release account is the second proof. It changes no function, rule or live page. For the web app it leaves an empty, unpublished version in Hosting.

### Search

The search kit goes out with the rest, on staging and on production, when all of this is true. Otherwise a staging run leaves it, says why, and continues with the other parts. On production, the [release rule](#which-versions-may-go-out) decides whether the release can go out without it.

The conditions:

- no controlled release is in progress, admission is open and Temporal owns search;
- the live workers have every change that search may need: no search code in the workers is newer than the live build, and no merge changed both search and the workers.

A deployment never rebuilds an index. If its fields or settings changed, the plan says so. An operator then compares the index and rebuilds it with `scripts/temporal-rebuild-search.mjs`.

### Released separately

- **Temporal workers**: [`scripts/temporal-worker-succession.mjs`](../ops/temporal/request-workers/README.md). The pipeline reads which build is live from the worker router. It never replaces workers. A worker change therefore stays off staging until an operator releases it.
- **Cloud Run process-audio, the audio hosts and the browser fallback**: they have their own manual procedures. Each production plan says whether their files changed.

## Release to production

1. Open Actions, **Release to production**, **Run workflow** on `main`. Leave the commit empty for the newest one that qualifies.
2. Read the plan in the run summary. It lists each part, the commits since production and what is not included. Nothing has changed yet.
3. Approve the `temporal-production` environment, or reject it.

A commit qualifies when it is on `main`, the staging workflow finished a deployment of it, and `temporal-application-validation` passed for it on `main`. That run finishes at once when the pull request already validated exactly the same files.

### Which versions may go out

**Production may only get a combination of versions that staging ran together.** Two versions of a part are the same if the files it is built from are the same, whatever the commit.

- Parts that staging ran at this commit are deployed.
- A part that was behind on staging, usually the workers, is left out. That is allowed only if production runs the same version of it that staging ran, and if none of the merges to be released also changed it.
- Anything else is refused, with the reason. So is a part whose live version is missing, unreadable or contradictory, unless it can simply be deployed again and nothing is left out.

So a change to the web app alone can go out while newer workers wait. A merge that changed both cannot.

**What the check cannot see:** a web change that relies on an *earlier* merge that changed only the workers. The plan lists the worker changes that are left out. Read that list before approving, and reject the release if something in it is needed. It is better to put both sides of such a change in one pull request.

If staging already runs newer workers than production, release the workers to production first.

If production does not match its last record, the deployment stops before changing anything. Something was released outside this pipeline, or after the plan was made. Check that it was wanted, [update the record](#the-record-of-what-is-live) and start a new release.

## The record of what is live

Each deployment writes a GitHub deployment with the task `release-record` on the commit. It holds the live commit of every part. The production plan reads the last one, because it has no access to Google before the approval.

After a release made outside this pipeline, such as a worker succession, update the record:

- Production: an operator runs `node scripts/release-deploy.mjs status --environment production --record`. This needs `gcloud` access to `urm-app` and a `gh` sign-in. It is also how the first record is written.
- Staging: start `deploy-staging`. It deploys what is missing, search included, and writes a new record. Without it, production cannot get the new combination.

`node scripts/release-deploy.mjs status --environment staging` only shows the live state.

## Go back

Start **Release to production** with the older commit and **allow rollback**. Functions, the email and image kits and the web app can go back, in reverse order. Rules, indexes, search and workers cannot: revert the change on `main` and release that commit. Workers have their own `rollback` command.

Going back also stops if it would delete a function that was added since, because the older commit does not list that function as retired. Revert the change on `main` instead, and list the function there.

Only commits that were deployed to staging by this pipeline can be released again. To undo only the web app quickly, use the release history in the Firebase Hosting console. The next plan recognises the version that it restored.

To undo a change on staging, revert it on `main`.

## Urgent fix

Merge the fix to `main` and release. The release also contains everything that was merged before it. If some of that must not go out yet, revert it on `main` first, release, and merge it again afterwards. The fix can go out while staging's workers are behind, if it does not touch them.

## When a deployment fails

- **Staging**: fix the cause and merge, or start `deploy-staging` again. The failed run leaves the deployment lock behind. The next run removes it once that run has ended and Google reports no Functions operation or `web-reads` deployment in progress. It never removes a lock that belongs to anything else.
- **Production**: the parts before the failure are live and the web app is still the old one. The record shows this. The failed run leaves the deployment lock behind. `node scripts/release-deploy.mjs unlock --environment production` says whether it can go and how to remove it; [DEPLOY_GUARD.md](../ops/temporal/DEPLOY_GUARD.md#reconcile-a-retained-failed-operation) has the details. Then start a new release: the same commit continues where it stopped, and an older one goes back. A part that stopped halfway can run either version, so the plan names both, and the release must be safe with both.
- **An old staging run is repeated**: it is refused if staging already runs a newer commit of `main`. Start `deploy-staging` instead.
- **A run shows as cancelled**: a newer push replaced it while it was waiting. The newer run deploys both.

## Checks

`durable-application` is the required check. It runs for every pull request, whatever it changes, and fails unless every planned job passed. The same workflow runs once for each commit on `main`, and a release needs that result.

The nightly media tool update opens its pull request with the workflow's own token. GitHub holds the checks of such a pull request until someone with write access opens it and selects **Approve workflows to run**. Each new nightly commit needs that again. Starting the check from the Actions page does not count for the pull request.

The rules above are tested in [`scripts/tests/release.test.mjs`](../scripts/tests/release.test.mjs) and [`scripts/test-automation-policy.py`](../scripts/test-automation-policy.py).

## Not automatic yet

**Staging workers.** An operator releases them. The pipeline can do it after the succession tool has been rehearsed in full and an operator has completed one real staging succession, including the retirement of the old build. The job must then accept only one Google sign-in. `prepareLocalReleaseADC` refuses every federated sign-in on staging today; it would accept a credential file only if all of this matches exactly:

- audience: the staging provider `projects/251680231116/locations/global/workloadIdentityPools/github-actions-pool/providers/github-provider`;
- token endpoint `https://sts.googleapis.com/v1/token`, subject token type `urn:ietf:params:oauth:token-type:jwt`, read from this run's own GitHub token address;
- impersonated account `github-staging-deployer@urm-app-staging.iam.gserviceaccount.com`, which must also be the account that `gcloud` uses;
- the GitHub token's own claims: repository ID `457572675`, owner ID `99371882`, ref `refs/heads/main`, event `push` or `workflow_dispatch`, workflow `deploy-staging.yml@refs/heads/main`.

`productionFederation` in `scripts/temporal-request-production.mjs` is the pattern. The same step should add an hourly run that retries a staging deployment that stopped, and a pull request check that compares the worker contract with the live build. That check needs two built trees and the succession tool, so it is too slow to run for every pull request.

**Production workers.** Releasing them from the release workflow is a separate decision for the owner. It would give that workflow control over running work, and production's sign-in rules would have to name `release-production.yml`. Until then an operator releases them, and the pipeline refuses whatever needs newer ones.
