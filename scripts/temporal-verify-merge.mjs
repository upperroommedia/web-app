// Only an intentional human merge of the reviewed staging tree may dispatch the
// initial migration. PR descriptions, labels, and user-supplied refs are untrusted.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { verifyMerge } from './temporal-production-preflight.mjs';
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const head = process.env.GITHUB_SHA;
assert.match(head, /^[a-f0-9]{40}$/);
const repo = 'repos/upperroommedia/web-app/';
const api = (path) => JSON.parse(execFileSync('gh', ['api', repo + path], { encoding: 'utf8' }));
const [match, ...others] = api('commits/' + head + '/pulls').filter(
  (p) => p.merge_commit_sha === head && p.base.ref === 'main'
);
assert(match && !others.length, 'Expected exactly one merged PR');
const pr = api('pulls/' + match.number);
const expectedBase = '6d0336a7efb3cfefdc75b471b09738ece432bfdb';
const tree = (sha) => api('git/commits/' + sha).tree.sha;
assert.match(pr.head.sha, /^[0-9a-f]{40}$/);
verifyMerge({ event, head, base: expectedBase, tree: tree(head), sourceTree: tree(pr.head.sha), pr, actor: 21961090 });
assert.equal(api('git/ref/heads/main').object.sha, head);
assert.equal(api('git/ref/heads/staging').object.sha, pr.head.sha);
const checks = api('actions/runs?head_sha=' + pr.head.sha + '&per_page=100');
assert.equal(checks.total_count, checks.workflow_runs.length);
for (const name of [
  'staging-classic-hosting',
  'staging-selective-deploy',
  'Temporal application validation',
  'Temporal platform validation',
]) {
  const runs = checks.workflow_runs.filter(
    (r) =>
      ['push', 'workflow_dispatch'].includes(r.event) &&
      r.head_branch === 'staging' &&
      r.head_sha === pr.head.sha &&
      r.name === name
  );
  assert(
    runs.length && runs.every((r) => r.conclusion === 'success'),
    name + ' has no clean staging result for this commit'
  );
}
console.log('Verified production merge', pr.number, pr.head.sha, head);
