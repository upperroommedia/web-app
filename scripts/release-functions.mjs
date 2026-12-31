// Finds out which functions a deployment would add, delete or start to retry, before it takes
// the deployment lock. The Firebase CLI asks about these in a terminal. In a workflow it refuses
// instead, and the guard then keeps the lock. Its --force option answers yes to every question
// at once, deletions included, so it is passed only after this check has read the answers.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { part } from './release-parts.mjs';

/** Functions that a release may delete. Add one in the pull request that removes it from the
 * source, for example { codebase: 'core', name: 'oldfunction', why: 'replaced in #123' }.
 * Any other function that is live but not in the source stops the release. */
export const retired = [];

const LABEL = 'firebase-functions-codebase';
const ETAG = 'firebase-declarative-security-etag';
const nameOf = (f) => f.name.split('/').at(-1);
const regionOf = (f) => f.name.split('/')[3];
const retries = (f) => f.eventTrigger?.retryPolicy === 'RETRY_POLICY_RETRY';
const mayDelete = (list, codebase, name) => list.some((r) => r.codebase === codebase && r.name === name);
const unexpected = (codebase, name) =>
  `${name} is live but not in the source of ${codebase}. If it should be deleted, add it to the retired functions in scripts/release-functions.mjs`;

/** The live functions of some codebases, each with whether it is retried. Kept in the release record. */
export function inventory(functions, codebases) {
  const members = (codebase) => functions.filter((f) => f.labels?.[LABEL] === codebase);
  return Object.fromEntries(
    codebases.map((codebase) => [codebase, Object.fromEntries(members(codebase).map((f) => [nameOf(f), retries(f)]).sort(([a], [b]) => (a < b ? -1 : 1)))])
  );
}

/** The same comparison from two release records, for the plan that is made without Google access. */
export function compareInventories(id, have, want, list = retired) {
  const changes = { added: [], removed: [], retried: [], refusals: [] };
  for (const codebase of part(id).codebases) {
    const [before, after] = [have?.[codebase], want?.[codebase]];
    if (!before || !after) {
      changes.refusals.push(`the ${before ? 'staging' : 'production'} record does not list the functions of ${codebase}`);
      continue;
    }
    for (const [name, retry] of Object.entries(after)) {
      if (!Object.hasOwn(before, name)) changes.added.push(name);
      if (retry && !before[name]) changes.retried.push(name);
    }
    for (const name of Object.keys(before).filter((n) => !Object.hasOwn(after, n))) {
      changes.removed.push(name);
      if (!mayDelete(list, codebase, name)) changes.refusals.push(unexpected(codebase, name));
    }
  }
  return changes;
}

/** Compare the source with the live functions, the way the Firebase CLI does. Everything it would
 * ask about is either an expected change or a refusal, so that --force can hide nothing. `want`
 * is what the CLI found in the source, `parameter` gives a parameter's value for one codebase. */
export function compareFunctions({ want, functions, parameter = () => undefined, list = retired }) {
  // Loaded here, because the plan job installs no packages.
  const { computeRolesEtag } = createRequire(import.meta.url)('firebase-tools/lib/gcp/iam.js');
  const changes = { added: [], removed: [], retried: [], refusals: [] };
  const refuse = (text) => changes.refusals.push(text);
  const matched = new Set();
  for (const [codebase, build] of Object.entries(want)) {
    for (const [name, endpoint] of Object.entries(build.endpoints ?? {})) {
      const regions = [endpoint.region ?? 'REGION_TBD'].flat().map((r) => {
        const expression = /^\{\{ params\.(\w+) \}\}$/.exec(r);
        return expression ? parameter(codebase, expression[1]) : r;
      });
      const retry = endpoint.eventTrigger?.retry ?? false;
      const minimum = endpoint.minInstances ?? 0;
      if (endpoint.platform !== 'gcfv2' || typeof retry !== 'boolean' || typeof minimum !== 'number' || regions.some((r) => !/^(REGION_TBD|[a-z]+-[a-z]+\d+)$/.test(r ?? ''))) {
        refuse(`the settings of ${name} cannot be read`);
        continue;
      }
      // Without a region of its own, a function stays where it is.
      const same = functions.filter((f) => nameOf(f) === name && (regions.includes('REGION_TBD') || regions.includes(regionOf(f))));
      same.forEach((f) => matched.add(f));
      if (!same.length || (!regions.includes('REGION_TBD') && same.length < regions.length)) changes.added.push(name);
      if (retry && !(same.length && same.every(retries))) changes.retried.push(name);
      if (regions.includes('REGION_TBD') && same.length > 1) refuse(`${name} runs in more than one region and the source names none`);
      if (same.some((f) => f.environment !== 'GEN_2')) refuse(`${name} would move to another generation, which can lose events`);
      if (minimum) refuse(`${name} asks for minimum instances, which cost money while idle`);
    }
    const members = functions.filter((f) => f.labels?.[LABEL] === codebase);
    const roles = members.map((f) => f.labels[ETAG]).filter(Boolean);
    const wanted = build.requiredRoles && computeRolesEtag(build.requiredRoles);
    if (wanted ? !roles.length || roles.some((r) => r !== wanted) : roles.length)
      refuse(`the Google permissions of ${codebase} change. An administrator has to deploy it once`);
  }
  for (const f of functions) {
    const codebase = f.labels?.[LABEL];
    if (matched.has(f) || !Object.hasOwn(want, codebase ?? '') || !f.labels['deployment-tool']?.startsWith('cli-firebase')) continue;
    changes.removed.push(nameOf(f));
    if (!mayDelete(list, codebase, nameOf(f))) refuse(unexpected(codebase, nameOf(f)));
  }
  return changes;
}

export const needsForce = (changes) => changes.retried.length > 0 || changes.removed.length > 0;

/** Changes that the approver did not see. */
export const unseen = (changes, approved) =>
  ['added', 'removed', 'retried'].flatMap((kind) =>
    changes[kind].filter((name) => !approved?.[kind]?.includes(name)).map((name) => `${name} would be ${kind === 'retried' ? 'newly retried' : kind}, which the approved plan did not show`)
  );

/** Builds one part and asks the Firebase CLI itself what the source contains. Changes nothing in
 * Google. It writes files into the checkout, so clean the checkout afterwards. */
export function discoverFunctions({ id, project, cwd = process.cwd(), env = process.env }) {
  const { codebases } = part(id);
  const run = (file, args, extra) => execFileSync(file, args, { cwd, encoding: 'utf8', env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20 });
  const selection = { kits: ['--install', '--without-search'], search: ['--install', '--only-search'] }[id] ?? ['--legacy'];
  const file = selection.includes('--legacy') ? 'firebase.legacy.json' : 'firebase.kits.json';
  run('node', ['scripts/create-kit-deploy-config.mjs', ...selection]);
  const config = JSON.parse(readFileSync(join(cwd, file), 'utf8'));
  config.functions = config.functions.filter((entry) => entry.kit || codebases.includes(entry.codebase));
  writeFileSync(join(cwd, file), JSON.stringify(config));
  for (const entry of config.functions)
    for (const command of [entry.predeploy ?? []].flat()) run('bash', ['-euc', command], { RESOURCE_DIR: join(cwd, entry.source) });
  const output = run('pnpm', ['exec', 'firebase', 'internaltesting:functions:discover', '--project', project, '--config', file, '--json'], { FIREBASE_CLI_EXPERIMENTS: 'internaltesting' });
  const { status, result: want } = JSON.parse(output);
  if (status !== 'success' || JSON.stringify(Object.keys(want).sort()) !== JSON.stringify([...codebases].sort()))
    throw new Error(`${part(id).name}: the source does not contain exactly ${codebases.join(', ')}`);
  const parameter = (codebase, name) => {
    const entry = config.functions.find((e) => (e.kit ? Object.hasOwn(e.instances, codebase) : e.codebase === codebase));
    const directory = entry.kit ? entry.instances[codebase] : entry.source;
    const values = ['.env', '.env.' + project]
      .map((f) => join(cwd, directory, f))
      .filter((f) => existsSync(f))
      .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/^(\w+)=["']?(.*?)["']?\s*$/gm)])
      .filter((m) => m[1] === name);
    return values.at(-1)?.[2] ?? want[codebase].params?.find((p) => p.name === name)?.default;
  };
  return { want, parameter };
}
