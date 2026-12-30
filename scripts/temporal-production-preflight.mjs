import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateRequestPlatforms } from './temporal-request-production.mjs';
import { createReleaseApi } from './temporal-release-api.mjs';
const area = 'projects/urm-app/locations/us-central1';
const hosting =
  'https://firebaseapphosting.googleapis.com/v1/projects/747878690617/locations/us-central1/backends/web-prod';
const cloud = 'https://run.googleapis.com/v2/';
const tasks = 'https://cloudtasks.googleapis.com/v2/' + area + '/queues/';

export function verifyMerge({ pr, event, head, base, parents, tree, sourceTree, actor }) {
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.equal(event.repository.id, 457572675);
  assert.equal(event.ref, 'refs/heads/main');
  assert.equal(event.forced, false);
  assert.equal(event.before, base);
  assert.equal(event.after, head);
  assert.match(pr.head.sha, /^[0-9a-f]{40}$/);
  assert.deepEqual(parents, [base, pr.head.sha]);
  assert.equal(pr.merged, true);
  assert.equal(pr.merge_commit_sha, head);
  assert.equal(pr.base.repo.id, 457572675);
  assert.equal(pr.head.repo.id, 457572675);
  assert.equal(pr.base.ref, 'main');
  assert.equal(pr.head.ref, 'staging');
  assert.equal(pr.merged_by.type, 'User');
  assert.equal(pr.merged_by.id, actor);
  assert.equal(event.sender.id, actor);
  assert.match(tree, /^[0-9a-f]{40}$/);
  assert.equal(tree, sourceTree);
}

export async function checkProductionSnapshot(input, api, expectedSource) {
  if (expectedSource !== undefined) {
    assert.match(expectedSource, /^[0-9a-f]{40}$/);
    assert.equal(input.production.workerBuildId, expectedSource, 'Stale production worker snapshot');
    assert.equal(input.staging.workerBuildId, expectedSource, 'Stale staging worker snapshot');
  }
  const { production, staging, previousBuild, router, dispatcher } = input;
  validateRequestPlatforms(production, staging);
  const build = production.workerBuildId,
    suffix = build.slice(0, 12);
  const checkFrozen = async () => {
    const t = await api(hosting + '/traffic');
    assert(!t.reconciling && t.etag && t.rolloutPolicy.disabled === true && t.rolloutPolicy.codebaseBranch === 'main');
    assert.match(previousBuild, /^build-[a-z0-9-]+$/);
    assert.deepEqual(t.current.splits, [
      { build: hosting.split('/v1/')[1] + '/builds/' + previousBuild, percent: 100 },
    ]);
    let token;
    do {
      const page = await api(
        hosting + '/rollouts?pageSize=100' + (token ? '&pageToken=' + encodeURIComponent(token) : '')
      );
      for (const rollout of page.rollouts ?? [])
        assert(['SUCCEEDED', 'FAILED', 'CANCELLED', 'SKIPPED'].includes(rollout.state), 'Unsettled rollout');
      token = page.nextPageToken;
    } while (token);
    return t.etag;
  };
  const initial = await checkFrozen();
  const names = [
    'urm-follow',
    'urm-wake',
    ...['controls', 'email', 'images', 'media', 'moses', 'orchestration', 'search'].map((k) => 'urm-wake-' + k),
  ];
  await Promise.all(
    names.map(async (name) => {
      const url = tasks + name + '-' + suffix;
      assert.equal((await api(url)).state, 'PAUSED');
      const page = await api(url + '/tasks?pageSize=1');
      assert(!page.tasks?.length && !page.nextPageToken, 'Candidate queue is not empty');
    })
  );
  for (const [pin, id] of [
    [router, 'urm-http-router-' + suffix],
    [dispatcher, 'urm-dispatch-' + build.slice(0, 20)],
  ]) {
    assert.equal(pin.name, area + '/services/' + id);
  }
  const services = [...production.workers, router, dispatcher];
  await Promise.all(
    services.map(async (pin) => {
      const url = cloud + pin.name;
      const [s, p] = await Promise.all([api(url), api(url + ':getIamPolicy')]);
      assert(s.uid === pin.uid && s.etag === pin.etag && p.etag === pin.iamEtag && !s.invokerIamDisabled);
      assert(!s.reconciling && s.latestReadyRevision === pin.revision && s.latestCreatedRevision === pin.revision);
      assert(s.terminalCondition.state === 'CONDITION_SUCCEEDED' && s.generation === s.observedGeneration);
      assert(
        s.trafficStatuses.length === 1 &&
          s.trafficStatuses[0].percent === 100 &&
          s.trafficStatuses[0].revision === pin.revision.split('/').at(-1)
      );
      assert(!p.bindings?.some((b) => b.members.some((m) => ['allUsers', 'allAuthenticatedUsers'].includes(m))));
      for (const scale of [s.scaling, s.template.scaling])
        assert(!scale?.minInstanceCount && !scale?.manualInstanceCount);
      const [c] = s.template.containers;
      assert.equal(s.template.containers.length, 1);
      assert.equal(c.image, production.workerImage);
      const key = pin === dispatcher ? 'TEMPORAL_DISPATCH_ADMISSION' : 'REQUEST_ENABLED';
      assert.deepEqual(
        c.env.filter((x) => x.name === key).map((x) => x.value),
        [pin === dispatcher ? 'disabled' : 'false']
      );
      const r = await api(cloud + pin.revision);
      assert.equal(r.uid, pin.revisionUid);
      assert.equal(r.containers[0].image, c.image);
    })
  );
  assert.equal(await checkFrozen(), initial);
  return { phase: 'disabled-snapshot', build, services: services.length, pausedQueues: names.length, previousBuild };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
  const api = createReleaseApi({ getAccessToken: () => token });
  const expectedSource = process.env.GITHUB_ACTIONS === 'true' ? process.env.VERIFIED_STAGING_SHA ?? '' : undefined;
  console.log(await checkProductionSnapshot(input, api, expectedSource));
}
