import { isDeepStrictEqual } from 'node:util';
// A disabled request-service receipt identifies candidate resources. It is never
// proof of a serving deployment, a queue registration or an ownership change.
import assert from 'node:assert/strict';
import { firebaseResourceEnvironment } from './temporal-platform.mjs';
const roles = ['controls', 'email', 'images', 'media', 'orchestration', 'search'];
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pinned = /^[0-9a-f]{64}$/;
export const hosting = 'cloud-run-request-services';
export function validateRequestPlatforms(prod, stage) {
  for (const [p, project, environment] of [
    [prod, 'urm-app', 'production'],
    [stage, 'urm-app-staging', 'staging'],
  ]) {
    assert.equal(p?.schemaVersion, 1);
    assert.equal(p.workerHosting, hosting);
    assert.equal(p.firebaseProjectId, project);
    assert.equal(p.environment, environment);
    assert.equal(p.connectionMode, 'temporal-cloud');
    assert.equal(p.cloudAccountId, 'qwejt');
    assert.equal(p.cloudRegion, 'us-central1');
    assert.equal(p.cloudProvider, 'gcp');
    assert.equal(p.cloudAddress, 'us-central1.gcp.api.temporal.io:7233');
    assert.equal(p.temporalNamespace, project + '.qwejt');
    assert.match(p.releaseId, uuid);
    assert.match(p.workerBuildId, /^[0-9a-f]{40}$/);
    const prefix = 'us-central1-docker.pkg.dev/' + project + '/urm-temporal/worker@sha256:';
    assert.ok(p.workerImage.startsWith(prefix) && pinned.test(p.workerImage.slice(prefix.length)));
    assert.deepEqual([...p.workerRoles].sort(), roles);
    firebaseResourceEnvironment(p);
    assert.deepEqual(
      Object.keys(p).sort(),
      'schemaVersion workerHosting connectionMode cloudRegion cloudAddress cloudProvider cloudAccountId workerRoles environment firebaseProjectId temporalNamespace workerBuildId workerImage firebaseResources releaseId workers'
        .split(' ')
        .sort()
    );
  }
  assert.notEqual(prod.releaseId, stage.releaseId);
  assert.ok(Array.isArray(prod.workers));
  assert.deepEqual(prod.workers.map((w) => w.role).sort(), roles);
  assert.deepEqual(Object.keys(stage.workers).sort(), roles);
  const seen = new Set();
  for (const w of prod.workers) {
    const id = 'urm-http-' + w.role + '-' + prod.workerBuildId.slice(0, 12);
    assert.equal(w.name, 'projects/urm-app/locations/us-central1/services/' + id);
    assert.match(w.uri, new RegExp('^https://' + id + '-[a-z0-9-]+[.]a[.]run[.]app$'));
    assert.ok(
      w.revision.startsWith(w.name + '/revisions/' + id + '-') &&
        /^[a-z0-9-]+$/.test(w.revision.slice(w.name.length + 11))
    );
    assert.match(w.planDigest, pinned);
    assert.ok(w.etag && w.iamEtag);
    const other = stage.workers[w.role];
    assert.equal(other.queue, 'urm-' + w.role);
    assert.equal(other.deploymentName, 'urm-worker-' + (w.role === 'orchestration' ? '' : w.role + '-') + 'staging');
    assert.match(other.account, /^[a-z0-9-]+@urm-app-staging[.]iam[.]gserviceaccount[.]com$/);
    assert.match(
      other.revision,
      new RegExp('^urm-http-' + w.role + '-' + stage.workerBuildId.slice(0, 12) + '-[a-z0-9-]+$')
    );
    for (const key of [w.uid, w.revisionUid, other.revisionUid]) {
      assert.match(key, uuid);
      assert(!seen.has(key));
      seen.add(key);
    }
  }
  assert.equal(new Set(Object.values(stage.workers).map((w) => w.account)).size, roles.length);
  return prod;
}

// Match the exact external account document produced by google-github-actions/auth.
// Never accept arbitrary executable, file or URL credential sources.
export function productionFederation(projectId, json, env) {
  if (
    projectId !== 'urm-app' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_REPOSITORY_ID !== '457572675' ||
    env.GITHUB_REPOSITORY_OWNER_ID !== '99371882' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    env.GITHUB_EVENT_NAME !== 'push' ||
    env.GITHUB_WORKFLOW_REF !== 'upperroommedia/web-app/.github/workflows/production-cutover.yml@refs/heads/main' ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  )
    return false;
  const audience =
    '//iam.googleapis.com/projects/747878690617/locations/global/workloadIdentityPools/urm-production-release/providers/github';
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.endsWith('.actions.githubusercontent.com')
  )
    return false;
  url.searchParams.set('audience', 'https:' + audience);
  const expected = {
    type: 'external_account',
    audience,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    credential_source: {
      url: url.href,
      headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
      format: { type: 'json', subject_token_field_name: 'value' },
    },
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/urm-controlled-release@urm-app.iam.gserviceaccount.com:generateAccessToken',
  };
  return isDeepStrictEqual(json, expected);
}
