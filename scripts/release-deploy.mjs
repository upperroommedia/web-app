#!/usr/bin/env node
// Deploys one commit to one environment, one part at a time. deploy.yml calls it for
// staging and for production, so staging rehearses the production path.
//
//   release-deploy.mjs status --environment production [--record]
//   release-deploy.mjs deploy --environment staging --commit SHA
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { github } from './release-github.mjs';
import { google, readLive, settleLock } from './release-live.mjs';
import { deploymentOrder, liveCommits, planParts, planRelease, releaseEnvironment, repository } from './release-parts.mjs';
import { planTable, stateDigest, writeRecord } from './release-promote.mjs';

const guard = (environment, ...rest) => ['node', 'scripts/temporal-deploy-guard.mjs', '--project', environment.project, ...rest];
const firebase = (environment, config, only, ...flags) => [
  './scripts/firebase-deploy-with-quota-retry.sh', 'deploy', '--project', environment.project,
  ...(config ? ['--config', config] : []), '--only', only, '--non-interactive', ...flags,
];

/** The commands for one part. The guard reads the arguments after `--` to decide whether the
 * running workers support them, so each Firebase target stays visible there. */
export function commandsFor(id, environment, commit) {
  const recorded = (...command) =>
    guard(environment, '--', 'node', 'scripts/release-record.mjs', environment.name, id, commit, '--', ...command);
  const functions = (config, only, ...flags) =>
    guard(environment, '--materialize-function-env', '--', ...firebase(environment, config, only, ...flags));
  const codebase = (name, ...flags) => [
    ['node', 'scripts/materialize-catalog-for-firebase.mjs'],
    ['node', 'scripts/create-kit-deploy-config.mjs', '--legacy'],
    functions('firebase.legacy.json', 'functions:' + name, ...flags),
  ];
  const kits = (selection) => [
    ['node', 'scripts/create-kit-deploy-config.mjs', '--install', selection],
    guard(
      environment,
      // Staging keeps search out of broad deployments unless the command asks for it.
      ...(selection === '--only-search' && environment.name === 'staging' ? ['--include-staging-search'] : []),
      '--materialize-function-env', '--', ...firebase(environment, 'firebase.kits.json', 'functions', '--force')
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
    'functions-core': () => codebase('core'),
    'functions-media': () => codebase('media', '--force'),
    'functions-image': () => codebase('image'),
    'functions-integrations': () => codebase('integrations'),
    kits: () => kits('--without-search'),
    search: () => kits('--only-search'),
    web: () => [['bash', 'scripts/deploy-static-web.sh', environment.webTarget]],
  };
  if (!Object.hasOwn(commands, id)) throw new Error(`This pipeline does not release ${id}`);
  return commands[id]();
}

/** The plan that was approved must still describe production. */
export function assertExpected(expected, live) {
  for (const [id, commit] of Object.entries(liveCommits(live)))
    if ((expected.live[id] ?? null) !== commit)
      throw new Error(`Production changed after this plan was made (${id}). Start a new release to see the current difference.`);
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
  environment, commit, repo, read, settle = async () => {}, run, clean, expected, force = false,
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
  onPlan(plan);
  if (refusals.length) throw new Error('Nothing was deployed.\n' + refusals.join('\n'));
  const done = [];
  let failure;
  for (const p of deploymentOrder(plan)) {
    log(`::group::${p.name}`);
    clean();
    const failed = commandsFor(p.id, environment, commit).find((command) => run(command) !== 0);
    log('::endgroup::');
    if (failed) {
      failure = `${p.name} failed. Parts after it were not started.`;
      break;
    }
    done.push(p.id);
  }
  const after = await read();
  if (!failure) {
    // Do not take an exit code for proof.
    const planned = new Set(deploymentOrder(plan).map((p) => p.id));
    const behind = planParts({ environment, target: commit, live: after, repo }).filter((p) => planned.has(p.id) && p.action !== 'none');
    if (behind.length) failure = 'Still not live after the deployment: ' + behind.map((p) => `${p.name} (${p.reason})`).join(', ');
  }
  return { plan, done, failure, live: liveCommits(after) };
}

function parse(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const flags = { '--force': 'force', '--allow-rollback': 'allowRollback', '--record': 'record' };
  const values = { '--environment': 'environment', '--commit': 'commit', '--expected': 'expected' };
  for (let i = 0; i < rest.length; i++) {
    if (Object.hasOwn(flags, rest[i])) options[flags[rest[i]]] = true;
    else if (Object.hasOwn(values, rest[i])) options[values[rest[i]]] = rest[++i];
    else throw new Error('Unknown option ' + rest[i]);
  }
  if (!['status', 'deploy'].includes(command)) throw new Error('Expected status or deploy');
  return { command, ...options, environment: releaseEnvironment(options.environment) };
}

async function main() {
  const { command, environment, commit, expected, ...options } = parse(process.argv.slice(2));
  const api = google({ project: environment.project });
  const read = () => readLive(environment, api);
  if (command === 'status') {
    const live = await read();
    console.log(JSON.stringify(live, null, 2));
    // For the first record, and after a release made outside this pipeline. Staging records
    // count only from the workflow: start deploy-staging instead.
    if (options.record && environment.name !== 'production') throw new Error('Start the deploy-staging workflow to record staging');
    if (options.record) {
      const commits = liveCommits(live);
      const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
      await writeRecord({ environment, commit: commits['functions-core'], live: commits, run: '', succeeded: true, api: github({ token }) });
    }
    return;
  }
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('deploy resets the checkout, so it runs only in GitHub Actions');
  const repo = repository();
  const write = (file, text) => file && appendFileSync(file, text);
  const childEnvironment = { ...process.env, GITHUB_SHA: commit, STORAGE_BUCKET: environment.bucket };
  const result = await deploy({
    ...options,
    environment, commit, repo, read,
    expected: expected ? JSON.parse(expected) : undefined,
    settle: () => settleLock({ environment, api, github: github() }),
    clean: () => cleanCheckout(repo, process.cwd(), commit),
    run: ([file, ...args]) => spawnSync(file, args, { stdio: 'inherit', env: childEnvironment }).status ?? 1,
    onPlan: (plan) => write(process.env.GITHUB_STEP_SUMMARY, `## ${environment.name}: ${commit.slice(0, 8)}\n\n${planTable(plan)}\n`),
  });
  write(
    process.env.GITHUB_OUTPUT,
    `live=${JSON.stringify(result.live)}\nstate=${stateDigest(result.live)}\nfunctions=${result.done.some((id) => id.startsWith('functions-'))}\nweb=${result.done.includes('web')}\n`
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
