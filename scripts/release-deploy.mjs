#!/usr/bin/env node
// Deploys one commit to one environment, one part at a time. deploy.yml calls it for
// staging and for production, so staging rehearses the production path.
//
//   release-deploy.mjs status --environment production [--record]
//   release-deploy.mjs unlock --environment production [--confirm OPERATION]
//   release-deploy.mjs deploy --environment staging --commit SHA
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareFunctions, discoverFunctions, needsForce, unseen } from './release-functions.mjs';
import { github } from './release-github.mjs';
import { google, readLive, settleLock, unlock } from './release-live.mjs';
import { missingAccess } from './release-permissions.mjs';
import { deploymentOrder, liveCommits, liveFunctions, part, planParts, planRelease, releaseEnvironment, repository, unsettledCommits } from './release-parts.mjs';
import { RECORD, functionList, planTable, stateDigest, writeRecord } from './release-promote.mjs';

const guard = (environment, ...rest) => ['node', 'scripts/temporal-deploy-guard.mjs', '--project', environment.project, ...rest];
const firebase = (environment, config, only, ...flags) => [
  './scripts/firebase-deploy-with-quota-retry.sh', 'deploy', '--project', environment.project,
  ...(config ? ['--config', config] : []), '--only', only, '--non-interactive', ...flags,
];

/** The four Functions codebases share one Firebase command. Firebase builds and updates them side
 * by side, and the workflow does not wait for each of them in turn. Every other part has its own. */
export function deploymentSteps(ordered) {
  const steps = [];
  for (const p of ordered) {
    const together = p.id.startsWith('functions-') && steps.at(-1)?.[0].id.startsWith('functions-');
    if (together) steps.at(-1).push(p);
    else steps.push([p]);
  }
  return steps;
}

/** The commands for one step: one part, or several Functions codebases. `force` only after the functions were compared. The guard reads the arguments after `--` to decide whether the
 * running workers support them, so each Firebase target stays visible there. */
export function commandsFor(step, environment, commit, { force = false } = {}) {
  const ids = [step].flat();
  const [id] = ids;
  const recorded = (...command) =>
    guard(environment, '--', 'node', 'scripts/release-record.mjs', environment.name, id, commit, '--', ...command);
  const flags = force ? ['--force'] : [];
  const codebases = () => [
    ['node', 'scripts/materialize-catalog-for-firebase.mjs'],
    ['node', 'scripts/create-kit-deploy-config.mjs', '--legacy'],
    guard(environment, '--materialize-function-env', '--', ...firebase(environment, 'firebase.legacy.json', ids.map((one) => one.replace('functions-', 'functions:')).join(','), ...flags)),
  ];
  const kits = (selection) => [
    ['node', 'scripts/create-kit-deploy-config.mjs', '--install', selection],
    guard(
      environment,
      // Staging keeps search out of broad deployments unless the command asks for it.
      ...(selection === '--only-search' && environment.name === 'staging' ? ['--include-staging-search'] : []),
      '--materialize-function-env', '--', ...firebase(environment, 'firebase.kits.json', 'functions', ...flags)
    ),
  ];
  const commands = {
    firestore: () => [recorded(...firebase(environment, null, 'firestore:rules,firestore:indexes'))],
    database: () => [recorded(...firebase(environment, null, 'database:rtdb'))],
    storage: () => [
      recorded(
        'bash', '-euc',
        `${firebase(environment, null, 'storage').join(' ')}\n` +
          `gcloud storage buckets update gs://${environment.bucket} --cors-file=config/storage-cors/${environment.name}.json`
      ),
    ],
    'functions-core': codebases,
    'functions-media': codebases,
    'functions-image': codebases,
    'functions-integrations': codebases,
    kits: () => kits('--without-search'),
    search: () => kits('--only-search'),
    web: () => [['bash', 'scripts/deploy-static-web.sh', environment.webTarget]],
  };
  for (const one of ids) if (!Object.hasOwn(commands, one)) throw new Error(`This pipeline does not release ${one}`);
  if (ids.length > 1 && !ids.every((one) => one.startsWith('functions-'))) throw new Error('Only Functions codebases are deployed together');
  return commands[id]();
}

/** The plan that was approved must still describe production. */
export function assertExpected(expected, live) {
  const unsettled = unsettledCommits(live);
  for (const [id, commit] of Object.entries(liveCommits(live)))
    if ((expected.live[id] ?? null) !== commit || String(expected.unsettled?.[id] ?? '') !== String(unsettled[id] ?? ''))
      throw new Error(
        `Production does not match the record that this plan was based on (${id}). Nothing was deployed. Something changed it outside this pipeline, or after the plan was made. ` +
          `Check that the change is wanted, record it with: ${RECORD} . Then start a new release.`
      );
}

/** Each part starts from the reviewed files, whatever the previous one generated. Other ignored
 * files stay: installed packages, build output and the Google sign-in file. */
export function cleanCheckout(repo, cwd, commit) {
  repo.git('reset', '--hard', '--quiet', commit);
  repo.git('clean', '-fd', '--quiet');
  // The guard refuses a leftover selection that includes staging search.
  for (const file of ['firebase.kits.json', 'firebase.legacy.json']) rmSync(join(cwd, file), { force: true });
}

export async function deploy({
  environment, commit, repo, read, inspect, access = async () => [], settle = async () => {}, run, clean, expected, force = false,
  allowRollback = false, log = console.log, onPlan = () => {},
}) {
  const production = environment.name === 'production';
  if (repo.git('rev-parse', 'HEAD').trim() !== commit) throw new Error('The checkout is not the commit to release');
  if (production && !expected) throw new Error('A production release needs the plan that was approved');
  if (production && force) throw new Error('Production deploys only what changed');
  await settle();
  const before = await read();
  if (production) assertExpected(expected, before);
  // The same decision as in the approved plan, now with what production reports itself.
  const { plan, refusals } = production
    ? planRelease({ target: commit, live: before, staging: expected.staging, repo, attempted: expected.commit, allowRollback })
    : { plan: planParts({ environment, target: commit, live: before, repo, force }), refusals: [] };
  // Re-running an old run asks for its old commit again. Going back happens on main, with a revert.
  if (!production)
    for (const p of deploymentOrder(plan).filter((q) => q.backwards && (q.commits ?? [q.live]).some((c) => repo.onMain(c))))
      refusals.push(`${p.name}: staging already runs a newer commit of main. Start "Deploy to staging" instead of repeating an old run.`);
  try {
    // Before the first part takes the deployment lock, so a refusal leaves nothing behind.
    if (!refusals.length) {
      for (const p of deploymentOrder(plan).filter((q) => part(q.id).codebases)) {
        p.functions = await inspect(p.id);
        const unknown = production ? unseen(p.functions, expected.functions?.[p.id]) : [];
        refusals.push(...[...p.functions.refusals, ...unknown].map((text) => `${p.name}: ${text}.`));
      }
      refusals.push(...(await access(deploymentOrder(plan).map((p) => p.id))));
    }
  } finally {
    onPlan(plan);
  }
  if (refusals.length) throw new Error('Nothing was deployed.\n' + refusals.join('\n'));
  const done = [];
  let failure;
  for (const step of deploymentSteps(deploymentOrder(plan))) {
    // Earlier parts take a while. What --force approves must still be what was checked.
    // It approves everything in its command, so every part of the step is compared.
    let force = false;
    for (const p of step.filter((q) => q.functions)) {
      const changes = await inspect(p.id);
      if (JSON.stringify(changes) !== JSON.stringify(p.functions))
        failure ??= `${p.name}: the live functions changed after they were checked. It and the parts after it were not started.`;
      force ||= needsForce(changes);
    }
    if (failure) break;
    const names = step.map((p) => p.name).join(', ');
    log(`::group::${names}`);
    clean();
    const failed = commandsFor(step.map((p) => p.id), environment, commit, { force }).find((command) => run(command) !== 0);
    log('::endgroup::');
    if (failed) {
      failure = `${names} failed. Parts after ${step.length > 1 ? 'them' : 'it'} were not started.`;
      break;
    }
    done.push(...step.map((p) => p.id));
  }
  const after = await read();
  if (!failure) {
    // Do not take an exit code for proof.
    const planned = new Set(deploymentOrder(plan).map((p) => p.id));
    const behind = planParts({ environment, target: commit, live: after, repo }).filter((p) => planned.has(p.id) && p.action !== 'none');
    if (behind.length) failure = 'Still not live after the deployment: ' + behind.map((p) => `${p.name} (${p.reason})`).join(', ');
  }
  return { plan, done, failure, live: liveCommits(after), functions: liveFunctions(after), unsettled: unsettledCommits(after) };
}

function parse(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const flags = { '--force': 'force', '--allow-rollback': 'allowRollback', '--record': 'record' };
  const values = { '--environment': 'environment', '--commit': 'commit', '--expected': 'expected', '--confirm': 'confirm' };
  for (let i = 0; i < rest.length; i++) {
    if (Object.hasOwn(flags, rest[i])) options[flags[rest[i]]] = true;
    else if (Object.hasOwn(values, rest[i])) options[values[rest[i]]] = rest[++i];
    else throw new Error('Unknown option ' + rest[i]);
  }
  if (!['status', 'unlock', 'deploy'].includes(command)) throw new Error('Expected status, unlock or deploy');
  return { command, ...options, environment: releaseEnvironment(options.environment) };
}

async function main() {
  const { command, environment, commit, expected, ...options } = parse(process.argv.slice(2));
  const api = google({ project: environment.project });
  const read = () => readLive(environment, api);
  const operatorToken = () => execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  if (command === 'unlock') return unlock({ environment, api, github: github({ token: operatorToken() }), confirm: options.confirm });
  if (command === 'status') {
    const live = await read();
    console.log(JSON.stringify(live, null, 2));
    // For the first record, and after a release made outside this pipeline. Staging records
    // count only from the workflow: start deploy-staging instead.
    if (options.record && environment.name !== 'production') throw new Error('Start the deploy-staging workflow to record staging');
    if (options.record) {
      const commits = liveCommits(live), unsettled = unsettledCommits(live);
      const repo = repository();
      repo.git('fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main');
      // A part that stopped halfway has no commit of its own. The newest one shows the direction.
      const newest = repo.newest([...Object.values(commits), ...Object.values(unsettled).flat()].filter(Boolean));
      if (!newest) throw new Error('No part of production runs a commit of main');
      await writeRecord({ environment, commit: newest, live: commits, functions: liveFunctions(live), unsettled, run: '', succeeded: true, api: github({ token: operatorToken() }) });
    }
    return;
  }
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('deploy resets the checkout, so it runs only in GitHub Actions');
  const repo = repository();
  const write = (file, text) => file && appendFileSync(file, text);
  const childEnvironment = { ...process.env, GITHUB_SHA: commit, STORAGE_BUCKET: environment.bucket };
  const found = new Map();
  const inspect = async (id) => {
    if (!found.has(id)) {
      cleanCheckout(repo, process.cwd(), commit);
      found.set(id, discoverFunctions({ id, project: environment.project, env: childEnvironment }));
    }
    return compareFunctions({ ...found.get(id), functions: await api.functions() });
  };
  const access = async (ids) =>
    ids.length ? missingAccess({ api, environment, ids, found: (id) => found.get(id), functions: await api.functions() }) : [];
  const result = await deploy({
    ...options,
    environment, commit, repo, read, inspect, access,
    expected: expected ? JSON.parse(expected) : undefined,
    settle: () => settleLock({ environment, api, github: github() }),
    clean: () => cleanCheckout(repo, process.cwd(), commit),
    run: ([file, ...args]) => spawnSync(file, args, { stdio: 'inherit', env: childEnvironment }).status ?? 1,
    onPlan: (plan) => write(process.env.GITHUB_STEP_SUMMARY, `## ${environment.name}: ${commit.slice(0, 8)}\n\n${planTable(plan)}\n${functionList(plan)}`),
  });
  write(
    process.env.GITHUB_OUTPUT,
    `live=${JSON.stringify({ live: result.live, functions: result.functions, unsettled: result.unsettled })}\nstate=${stateDigest(result.live, result.functions, result.unsettled)}\nfunctions=${result.done.some((id) => id.startsWith('functions-'))}\nweb=${result.done.includes('web')}\n`
  );
  for (const p of result.plan.filter((q) => ['held', 'waiting'].includes(q.action)))
    console.log(`::warning title=${p.name} stay behind::${p.action === 'held' ? 'They are released separately' : 'Waiting: ' + p.reason}. Releases that need the newer version are refused.`);
  write(process.env.GITHUB_STEP_SUMMARY, `\n${result.failure ? 'Failed: ' + result.failure : 'Deployed: ' + (result.done.join(', ') || 'nothing had to change')}\n`);
  if (result.failure) throw new Error(result.failure);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error('::error::' + error.message.replaceAll('\n', '%0A'));
    process.exitCode = 1;
  });
