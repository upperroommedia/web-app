#!/usr/bin/env node
// Chooses the commit for a production release and describes what it would change.
// Runs before the approval, so it uses GitHub only and has no Google identity.
//
//   release-promote.mjs plan      reads COMMIT, ALLOW_ROLLBACK and INCLUDE_SEARCH
//   release-promote.mjs record    writes what a finished deployment left live
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPOSITORY, github } from './release-github.mjs';
import {
  COMMIT, liveCommits, parts, planParts, productionRefusals, releaseEnvironment, relevant, repository, unmanagedChanges,
} from './release-parts.mjs';

const TASK = 'release-record';
const ACTIONS_BOT = 41898282;
const VALIDATION = 'temporal-application-validation.yml';
export const recordJob = (environment, commit) => `Record ${environment} at ${commit}`;

// Commit subjects and file names are written by other people. Show them as plain text.
const plain = (text) =>
  String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200).replace(/[&<>|`*_[\]()#!\\@]/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (commit) => (commit ? commit.slice(0, 8) : 'unknown');

export function planTable(plan) {
  const actions = { deploy: 'Deploy', held: 'Released separately', none: 'No change' };
  return [
    '| Part | Live now | Action | Why |',
    '| --- | --- | --- | --- |',
    ...plan.map((p) => `| ${p.name} | ${short(p.live)} | ${actions[p.action]} | ${plain(p.reason)}${p.backwards ? ', going back' : ''} |`),
    '',
  ].join('\n');
}

/** Newest first. Commits are checked before use, because a record can be written by others. */
const recordsOf = async (api, environment) =>
  (await api(`deployments?task=${TASK}&environment=${environment.githubEnvironment}&per_page=100`)).map((d) => {
    const payload = typeof d.payload === 'string' ? JSON.parse(d.payload || '{}') : d.payload ?? {};
    const commit = COMMIT.test(payload.commit ?? '') ? payload.commit : null;
    const live = Object.fromEntries(Object.entries(payload.live ?? {}).map(([id, c]) => [id, { commit: c }]));
    return { commit, run: String(payload.run ?? ''), live: liveCommits(live), creator: d.creator?.id, by: d.creator?.login, at: d.created_at };
  });

/** Why this staging record does not allow a promotion, or undefined. Anyone with push access can
 * create a deployment, so the record counts only if the staging workflow itself wrote it. */
export async function stagingRefusal({ record, api, repo }) {
  const { commit } = record;
  const staging = releaseEnvironment('staging');
  if (!COMMIT.test(commit ?? '') || !/^[1-9][0-9]*$/.test(record.run)) return 'its staging record is incomplete';
  if (!repo.available(commit) || !repo.isAncestor(commit, 'origin/main')) return 'it is not on main';
  const run = await api('actions/runs/' + record.run);
  if (
    record.creator !== ACTIONS_BOT ||
    run.path !== '.github/workflows/deploy-staging.yml' ||
    run.head_branch !== 'main' ||
    run.head_repository?.full_name !== REPOSITORY ||
    !['push', 'workflow_dispatch'].includes(run.event)
  )
    return 'its staging record was not written by the staging workflow';
  const { jobs } = await api(`actions/runs/${record.run}/jobs?filter=all&per_page=100`);
  const written = jobs.some((j) => j.name.split(' / ').at(-1) === recordJob('staging', commit) && j.conclusion === 'success');
  if (!written) return 'the staging workflow did not finish it';
  for (const definition of parts) {
    const live = record.live[definition.id];
    const changed = live ? repo.changed(live, commit) : undefined;
    if (!changed) return `staging did not know its live commit for ${definition.name}`;
    if (relevant(staging, definition, changed).length)
      return `staging still ran an older version of ${definition.name} (${short(live)})`;
  }
  const { workflow_runs: runs } = await api(`actions/workflows/${VALIDATION}/runs?head_sha=${commit}&branch=main&event=push&per_page=20`);
  if (!runs.some((r) => r.head_sha === commit && r.conclusion === 'success')) return 'validation has not passed on main';
  return undefined;
}

export async function choose({ requested, api, repo }) {
  if (requested && !COMMIT.test(requested)) throw new Error('Enter the full 40-character commit');
  const records = (await recordsOf(api, releaseEnvironment('staging'))).filter((r) => !requested || r.commit === requested);
  const skipped = new Map();
  // Newest first. A commit can have several records, and an older one may still qualify it.
  for (const record of records.slice(0, 40)) {
    const reason = await stagingRefusal({ record, api, repo });
    if (!reason) return { commit: record.commit, skipped: [...skipped.values()] };
    skipped.set(record.commit, { commit: record.commit, reason });
  }
  const reasons = [...skipped.values()].slice(0, 10).map((s) => `- ${short(s.commit)}: ${s.reason}`);
  throw new Error(
    [requested ? `${short(requested)} cannot be released.` : 'No commit can be released yet.', ...(reasons.length ? reasons : ['- staging has no record of it'])].join('\n')
  );
}

export async function promote({ requested = '', allowRollback = false, search = false, api, repo }) {
  const environment = releaseEnvironment('production');
  const { commit, skipped } = await choose({ requested, api, repo });
  // For display only. The deployment job compares this with production itself after the approval.
  const [last] = await recordsOf(api, environment);
  if (!last?.commit) throw new Error('Production has no release record. Write the first one as described in docs/RELEASES.md.');
  const live = Object.fromEntries(parts.map((p) => [p.id, { commit: last.live[p.id] }]));
  const plan = planParts({ environment, target: commit, live, repo, search, attempted: last.commit });
  const refusals = productionRefusals(plan, { allowRollback });
  const known = [...new Set(plan.map((p) => p.live).filter((c) => c && repo.available(c)))];
  const oldest = known.find((c) => known.every((other) => repo.isAncestor(c, other))) ?? known[0];
  return {
    commit, skipped, plan, refusals, expected: { commit: last.commit, live: last.live },
    changes: plan.some((p) => p.action === 'deploy'),
    commits: oldest ? repo.commits(oldest, commit) : [],
    removed: oldest ? repo.commits(commit, oldest) : [],
    unmanaged: unmanagedChanges(oldest ? repo.changed(oldest, commit) ?? [] : []),
    last,
  };
}

export function summary(r) {
  const list = (commits) => commits.slice(0, 100).map((c) => `- ${short(c.commit)} ${plain(c.subject)}`).join('\n');
  return [
    `## Release ${short(r.commit)} to production`,
    '',
    r.refusals.length ? '**This release is refused.**\n\n' + r.refusals.map((t) => '- ' + plain(t)).join('\n') + '\n'
      : r.changes ? 'Nothing has changed yet. Approve the `temporal-production` environment to start.\n'
        : 'Production already runs this version. There is nothing to approve.\n',
    planTable(r.plan),
    `Production as recorded on ${plain(r.last.at)} by ${plain(r.last.by)}. The release stops after the approval if production no longer matches.\n`,
    `### Commits since production\n\n${list(r.commits) || 'None.'}\n`,
    ...(r.removed.length ? [`### Commits this takes back out\n\n${list(r.removed)}\n`] : []),
    '### Not part of this release\n',
    ...r.unmanaged.map((u) => `- ${u.name}: ${u.note}.${u.changed.length ? ` **${u.changed.length} files changed since the last release.**` : ''}`),
    ...(r.skipped.length ? ['\n### Newer commits that do not qualify\n', ...r.skipped.slice(0, 10).map((s) => `- ${short(s.commit)}: ${plain(s.reason)}`)] : []),
    '',
  ].join('\n');
}

/** Kept as a GitHub deployment on the exact commit, where it outlives logs and artifacts. */
export async function writeRecord({ environment, commit, live, run, succeeded, api }) {
  if (!COMMIT.test(commit) || parts.some((p) => live[p.id] !== null && !COMMIT.test(live[p.id] ?? '')))
    throw new Error('The deployment did not report what is live');
  const deployment = await api('deployments', {
    ref: commit, task: TASK, environment: environment.githubEnvironment, auto_merge: false, required_contexts: [],
    production_environment: environment.name === 'production',
    description: succeeded ? 'Live state after a release' : 'Live state after a release that stopped',
    payload: { commit, run, live },
  });
  await api(`deployments/${deployment.id}/statuses`, {
    state: succeeded ? 'success' : 'failure', auto_inactive: false,
    ...(run ? { log_url: `https://github.com/${REPOSITORY}/actions/runs/${run}` } : {}),
  });
}

async function main() {
  const { env } = process;
  if (process.argv[2] === 'record')
    return writeRecord({
      environment: releaseEnvironment(env.ENVIRONMENT), commit: env.COMMIT, live: JSON.parse(env.LIVE),
      run: env.GITHUB_RUN_ID, succeeded: env.RESULT === 'success', api: github(),
    });
  if (process.argv[2] !== 'plan') throw new Error('Expected plan or record');
  if (env.GITHUB_REF !== 'refs/heads/main') throw new Error('Start this workflow from main');
  const result = await promote({
    requested: env.COMMIT.trim(), allowRollback: env.ALLOW_ROLLBACK === 'true', search: env.INCLUDE_SEARCH === 'true',
    api: github(), repo: repository(),
  });
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary(result));
  if (result.refusals.length) throw new Error('This release is refused.\n' + result.refusals.join('\n'));
  appendFileSync(env.GITHUB_OUTPUT, `commit=${result.commit}\nchanges=${result.changes}\nexpected=${JSON.stringify(result.expected)}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error('::error::' + error.message.replaceAll('\n', '%0A'));
    process.exitCode = 1;
  });
