#!/usr/bin/env node
// Chooses the commit for a production release and describes what it would change.
// Runs before the approval, so it uses GitHub only and has no Google identity.
//
//   release-promote.mjs plan      reads COMMIT and ALLOW_ROLLBACK
//   release-promote.mjs record    writes what a finished deployment left live
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareInventories } from './release-functions.mjs';
import { REPOSITORY, github } from './release-github.mjs';
import {
  COMMIT, deploymentOrder, liveCommits, part, parts, planRelease, releaseEnvironment, repository, unmanagedChanges,
} from './release-parts.mjs';

/** Writes down what production runs now. Needed once, and after changes made outside this pipeline. */
export const RECORD = 'node scripts/release-deploy.mjs status --environment production --record';
const TASK = 'release-record';
const ACTIONS_BOT = 41898282;
const VALIDATION = 'temporal-application-validation.yml';
/** Identifies what a deployment left live, whatever the order of the parts. */
export function stateDigest(live, functions = {}, unsettled = {}) {
  const sorted = (map) => Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1));
  const state = [parts.map((p) => [live[p.id] ?? null, unsettled[p.id] ?? []]), sorted(functions).map(([codebase, members]) => [codebase, sorted(members)])];
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}
/** The name of the job that writes a record. Only the run itself decides its job names. */
export const recordJob = (environment, commit, live, functions, unsettled) =>
  `Record ${environment} at ${commit} (${stateDigest(live, functions, unsettled)})`;

// Commit subjects and file names are written by other people. Show them as plain text.
const plain = (text) =>
  String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200).replace(/[&<>|`*_[\]()#!\\@]/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (commit) => (commit ? commit.slice(0, 8) : 'unknown');

export function planTable(plan) {
  const actions = { deploy: 'Deploy', held: 'Released separately', waiting: 'Waits', left: 'Left out', none: 'No change' };
  return [
    '| Part | Live now | Action | Why |',
    '| --- | --- | --- | --- |',
    ...plan.map((p) => `| ${p.name} | ${p.commits ? p.commits.map(short).join(' or ') : short(p.live)} | ${actions[p.action]} | ${plain(p.reason)}${p.backwards ? ', going back' : ''} |`),
    '',
  ].join('\n');
}

/** What happens to single functions in the parts that are deployed. */
export function functionList(plan) {
  const kinds = { added: 'new', retried: 'newly retried after a failure', removed: '**deleted**' };
  const lines = plan
    .filter((p) => p.functions)
    .flatMap((p) => Object.entries(kinds).filter(([kind]) => p.functions[kind].length).map(([kind, text]) => `- ${p.name}, ${text}: ${p.functions[kind].map(plain).join(', ')}`));
  return plan.some((p) => p.functions) ? `### Functions\n\n${lines.join('\n') || 'None is new, deleted or newly retried.'}\n` : '';
}

/** Codebase names and function names from a record, without anything else that it may contain. */
function recordedFunctions(functions) {
  const named = (map) => Object.entries(map ?? {}).filter(([name]) => /^[\w-]{1,100}$/.test(name));
  return Object.fromEntries(named(functions).map(([codebase, members]) => [codebase, Object.fromEntries(named(members).map(([name, retry]) => [name, retry === true]))]));
}

/** Newest first. Commits are checked before use, because a record can be written by others. */
const recordsOf = async (api, environment) =>
  (await api(`deployments?task=${TASK}&environment=${environment.githubEnvironment}&per_page=100`)).map((d) => {
    const payload = typeof d.payload === 'string' ? JSON.parse(d.payload || '{}') : d.payload ?? {};
    const commit = COMMIT.test(payload.commit ?? '') ? payload.commit : null;
    const live = Object.fromEntries(Object.entries(payload.live ?? {}).map(([id, c]) => [id, { commit: c }]));
    const unsettled = Object.fromEntries(
      parts.map((p) => [p.id, payload.unsettled?.[p.id]]).filter(([, commits]) => Array.isArray(commits) && commits.length && commits.every((c) => COMMIT.test(c)))
    );
    return { commit, run: String(payload.run ?? ''), live: liveCommits(live), unsettled, functions: recordedFunctions(payload.functions), creator: d.creator?.id, by: d.creator?.login, at: d.created_at };
  });

/** Why this staging record does not allow a promotion, or undefined. Anyone with push access can
 * create a deployment, so the record counts only if the staging workflow itself wrote it. */
export async function stagingRefusal({ record, api, repo }) {
  const { commit } = record;
  if (!COMMIT.test(commit ?? '') || !/^[1-9][0-9]*$/.test(record.run)) return 'its staging record is incomplete';
  if (!repo.onMain(commit)) return 'it is not on main';
  const run = await api('actions/runs/' + record.run);
  if (
    record.creator !== ACTIONS_BOT ||
    run.path !== '.github/workflows/deploy-staging.yml' ||
    run.head_branch !== 'main' ||
    run.head_repository?.full_name !== REPOSITORY ||
    !['push', 'workflow_dispatch'].includes(run.event)
  )
    return 'its staging record was not written by the staging workflow';
  // For a run of a tag, GitHub reports the name of the tag as the branch.
  if (!repo.onMain(run.head_sha)) return 'its staging workflow did not run from main';
  const { jobs } = await api(`actions/runs/${record.run}/jobs?filter=all&per_page=100`);
  const written = jobs.some((j) => j.name.split(' / ').at(-1) === recordJob('staging', commit, record.live, record.functions, record.unsettled) && j.conclusion === 'success');
  if (!written) return 'the staging workflow did not finish it, or did not write this record';
  const { workflow_runs: runs } = await api(`actions/workflows/${VALIDATION}/runs?head_sha=${commit}&branch=main&event=push&per_page=20`);
  if (!runs.some((r) => r.head_sha === commit && r.conclusion === 'success')) return 'validation has not passed on main';
  return undefined;
}

/** The newest commit that staging validated and that production may get as it is. */
export async function choose({ requested, api, repo, decide }) {
  if (requested && !COMMIT.test(requested)) throw new Error('Enter the full 40-character commit');
  const records = (await recordsOf(api, releaseEnvironment('staging'))).filter((r) => !requested || r.commit === requested);
  const skipped = new Map();
  let refused;
  // Newest first. A commit can have several records, and an older one may still qualify it.
  for (const record of records.slice(0, 40)) {
    let reason = await stagingRefusal({ record, api, repo });
    if (!reason) {
      const decision = decide(record);
      if (!decision.refusals.length) return { ...decision, commit: record.commit, staging: record.live, skipped: [...skipped.values()] };
      refused ??= { ...decision, commit: record.commit, staging: record.live };
      reason = decision.refusals.join(' ');
    }
    skipped.set(record.commit, { commit: record.commit, reason });
  }
  // Show the plan of the newest refused commit, because its reasons say what to do next.
  if (refused) return { ...refused, skipped: [...skipped.values()].filter((s) => s.commit !== refused.commit) };
  const reasons = [...skipped.values()].slice(0, 10).map((s) => `- ${short(s.commit)}: ${s.reason}`);
  throw new Error(
    [requested ? `${short(requested)} cannot be released.` : 'No commit can be released yet.', ...(reasons.length ? reasons : ['- staging has no record of it'])].join('\n')
  );
}

export async function promote({ requested = '', allowRollback = false, api, repo }) {
  // For display only. The deployment job compares this with production itself after the approval.
  const [last] = await recordsOf(api, releaseEnvironment('production'));
  if (!last?.commit) throw new Error('Production has no release record. Write the first one: ' + RECORD);
  const live = Object.fromEntries(
    parts.map(({ id }) => [id, last.unsettled[id] ? { commit: null, problem: 'a deployment stopped halfway', commits: last.unsettled[id] } : { commit: last.live[id] }])
  );
  const decide = (record) => {
    const { plan, refusals } = planRelease({ target: record.commit, live, staging: record.live, repo, attempted: last.commit, allowRollback });
    for (const p of deploymentOrder(plan).filter((q) => part(q.id).codebases)) {
      p.functions = compareInventories(p.id, last.functions, record.functions);
      refusals.push(...p.functions.refusals.map((text) => `${p.name}: ${text}.`));
    }
    return { plan, refusals };
  };
  const { commit, staging, skipped, plan, refusals } = await choose({ requested, api, repo, decide });
  const known = [...new Set(plan.flatMap((p) => p.commits ?? p.live).filter((c) => c && repo.available(c)))];
  const oldest = known.find((c) => known.every((other) => repo.isAncestor(c, other))) ?? known[0];
  const functions = Object.fromEntries(plan.filter((p) => p.functions).map((p) => [p.id, { added: p.functions.added, removed: p.functions.removed, retried: p.functions.retried }]));
  return {
    commit, skipped, plan, refusals, expected: { commit: last.commit, live: last.live, unsettled: last.unsettled, staging, functions },
    changes: plan.some((p) => p.action === 'deploy'),
    commits: oldest ? repo.commits(oldest, commit) : [],
    removed: oldest ? repo.commits(commit, oldest) : [],
    unmanaged: unmanagedChanges(oldest ? repo.changed(oldest, commit) ?? [] : []),
    last,
  };
}

export function summary(r) {
  const list = (commits) =>
    [...commits.slice(0, 100).map((c) => `- ${short(c.commit)} ${plain(c.subject)}`), ...(commits.length > 100 ? [`- and ${commits.length - 100} more`] : [])].join('\n');
  return [
    `## Release ${short(r.commit)} to production`,
    '',
    r.refusals.length ? '**This release is refused.**\n\n' + r.refusals.map((t) => '- ' + plain(t)).join('\n') + '\n'
      : r.changes ? 'Nothing has changed yet. Approve the `temporal-production` environment to start.\n'
        : 'Production already runs this version. There is nothing to approve.\n',
    planTable(r.plan),
    functionList(r.plan),
    `Production as recorded on ${plain(r.last.at)} by ${plain(r.last.by)}. The release stops after the approval if production no longer matches. If it was changed outside this pipeline, run \`${RECORD}\` first.\n`,
    ...r.plan
      .filter((p) => p.action === 'left')
      .map(
        (p) =>
          `### Left out: ${p.name}\n\nProduction keeps the version it has, which is the one staging ran this commit with. ` +
          `These merged changes to it are not included:\n\n${list(p.left)}\n\n` +
          '**Reject this release if a change below needs one of them.** The check finds a merge that changed both. It cannot see that one merge relies on an earlier one.\n'
      ),
    `### Commits since production\n\n${list(r.commits) || 'None.'}\n`,
    ...(r.removed.length ? [`### Commits this takes back out\n\n${list(r.removed)}\n`] : []),
    '### Not part of this release\n',
    ...r.unmanaged.map((u) => `- ${u.name}: ${u.note}.${u.changed.length ? ` **${u.changed.length} files changed since the last release.**` : ''}`),
    ...(r.skipped.length ? ['\n### Other commits that cannot be released\n', ...r.skipped.slice(0, 10).map((s) => `- ${short(s.commit)}: ${plain(s.reason)}`)] : []),
    '',
  ].join('\n');
}

/** Kept as a GitHub deployment on the exact commit, where it outlives logs and artifacts. */
export async function writeRecord({ environment, commit, live, functions, unsettled = {}, run, succeeded, api }) {
  if (!functions || !COMMIT.test(commit) || parts.some((p) => live[p.id] !== null && !COMMIT.test(live[p.id] ?? '')))
    throw new Error('The deployment did not report what is live');
  const deployment = await api('deployments', {
    ref: commit, task: TASK, environment: environment.githubEnvironment, auto_merge: false, required_contexts: [],
    production_environment: environment.name === 'production',
    description: succeeded ? 'Live state after a release' : 'Live state after a release that stopped',
    payload: { commit, run, live, functions, unsettled },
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
      environment: releaseEnvironment(env.ENVIRONMENT), commit: env.COMMIT, ...JSON.parse(env.LIVE),
      run: env.GITHUB_RUN_ID, succeeded: env.RESULT === 'success', api: github(),
    });
  if (process.argv[2] !== 'plan') throw new Error('Expected plan or record');
  if (env.GITHUB_REF !== 'refs/heads/main') throw new Error('Start this workflow from main');
  const result = await promote({
    requested: env.COMMIT.trim(), allowRollback: env.ALLOW_ROLLBACK === 'true',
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
