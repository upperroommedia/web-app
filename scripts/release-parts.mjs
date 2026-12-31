// What a release consists of, and how to decide what one commit still has to deploy.
// Nothing here talks to GitHub or Google. The live commit of each part comes from
// release-live.mjs, never from the push that started a run.
import { execFileSync } from 'node:child_process';

export const COMMIT = /^[a-f0-9]{40}$/;
export const SEARCH_KIT = 'function-kits/firestore-algolia-search/';

const environments = {
  staging: {
    project: 'urm-app-staging',
    githubEnvironment: 'staging',
    hostingSite: 'urm-app-staging',
    bucket: 'urm-app-staging.firebasestorage.app',
    webTarget: 'staging',
    // Search is released on staging only inside a controlled release.
    held: ['workers', 'search'],
  },
  production: {
    project: 'urm-app',
    githubEnvironment: 'temporal-production',
    hostingSite: 'urm-app',
    bucket: 'urm-app.appspot.com',
    webTarget: 'prod',
    held: ['workers'],
  },
};
/** There is no default. A missing or misspelled name must never reach production. */
export function releaseEnvironment(name) {
  if (typeof name !== 'string' || !Object.hasOwn(environments, name))
    throw new Error('Name the environment exactly: staging or production');
  return { name, ...environments[name] };
}

// Tests and prose never change what runs. sentryBuildInfo.ts is rewritten by each deployment.
const inert =
  /(^|\/)(test|tests|__tests__|__mocks__)\/|\.(test|spec|tear)\.[cm]?[jt]sx?$|\.md$|^functions\/src\/sentryBuildInfo\.ts$/;
const backendTooling =
  /^(firebase\.json|\.firebaserc|scripts\/(temporal-deploy-guard|temporal-function-env|materialize-catalog-for-firebase|write-sentry-build-info|create-kit-deploy-config)\.mjs|scripts\/firebase-deploy-with-quota-retry\.sh)$|^\.github\/actions\/setup-backend-deploy\//;
const workspace = /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.json|turbo\.json)$|^patches\//;
const packages = /^packages\/(contracts|shared|orchestration)\//;
const functionSource = /^(functions\/(src\/|package\.json$|tsconfig)|apps\/web\/(firebase|shared|types)\/)/;
const codebase = (name) => [new RegExp('^functions-' + name + '/'), functionSource, packages, workspace, backendTooling];

/** In the order they are deployed. Rules and indexes only add what new code needs, so they go
 * first. The browser goes last, because it calls everything else. */
export const parts = [
  { id: 'firestore', name: 'Firestore rules and indexes', paths: [/^firestore\.(rules|indexes\.json)$/, backendTooling], rollback: false },
  { id: 'database', name: 'Realtime Database rules', paths: [/^database\.rules\.json$/, backendTooling], rollback: false },
  { id: 'storage', name: 'Storage rules and CORS', paths: [/^storage\.rules$/, /^config\/storage-cors\//, backendTooling], rollback: false },
  {
    // Released by scripts/temporal-worker-succession.mjs. The image is built from this source.
    id: 'workers',
    name: 'Temporal workers',
    paths: [
      /^apps\/(temporal-worker|process-audio)\//,
      /^functions\/(src\/|package\.json$|tsconfig)/,
      /^function-kits\/(firestore-send-email|firestore-algolia-search)\/(src\/|package(-lock)?\.json$|tsconfig)/,
      /^ops\/temporal\/request-workers\/(service|router)\.cjs$/,
      /^scripts\/(build-temporal-workflows|check-temporal-history-runtime)\.mjs$/,
      packages,
      workspace,
    ],
    rollback: false,
  },
  { id: 'functions-core', name: 'Functions: core', codebases: ['core'], paths: codebase('core'), rollback: true },
  { id: 'functions-media', name: 'Functions: media', codebases: ['media'], paths: codebase('media'), rollback: true },
  { id: 'functions-image', name: 'Functions: image', codebases: ['image'], paths: codebase('image'), rollback: true },
  { id: 'functions-integrations', name: 'Functions: integrations', codebases: ['integrations'], paths: codebase('integrations'), rollback: true },
  {
    id: 'kits',
    name: 'Function kits: email and images',
    codebases: ['firestore-send-email', 'image-processing-api'],
    paths: [/^function-kits\/(firestore-send-email|image-processing-api)\//, backendTooling],
    rollback: true,
  },
  {
    id: 'search',
    name: 'Function kit: search',
    codebases: ['images-index', 'lists-index', 'sermons-index', 'speakers-index', 'users-index'],
    paths: [new RegExp('^' + SEARCH_KIT)],
    rollback: false,
  },
  {
    id: 'web',
    name: 'Web app',
    paths: [
      /^apps\/web\//,
      /^ops\/web-reads\//,
      /^functions\/src\//,
      /^functions-core\/tsconfig\.json$/,
      /^(\.npmrc|firebase\.web\.json)$/,
      /^scripts\/(build-staging-thumbnails|retain-hosting-assets)\.mjs$/,
      /^scripts\/deploy-static-web\.sh$/,
      packages,
      workspace,
    ],
    rollback: true,
  },
];
export const part = (id) => parts.find((p) => p.id === id);

/** Running services that this pipeline leaves alone. Every plan says so. */
export const unmanaged = [
  {
    name: 'Cloud Run process-audio',
    paths: /^(apps\/process-audio\/|scripts\/deploy-process-audio\.sh$)/,
    note: 'left as it is. It keeps its own manual workflow',
  },
  {
    name: 'Audio hosts (Moses, Hetzner) and the browser fallback',
    paths: /^(ops\/(process-audio-[a-z-]+|browser-fallback-home)\/|apps\/browser-fallback\/|Dockerfile\.browser-fallback|scripts\/(deploy-process-audio-hetzner|deploy-(cloudflare-)?browser-fallback))/,
    note: 'released by hand, see the README files under ops/',
  },
];

/** Settings that belong to the other environment cannot change this one. */
function otherEnvironment(environment, path) {
  const other = environment.name === 'staging' ? 'production' : 'staging';
  return (
    path.endsWith('/.env.' + releaseEnvironment(other).project) ||
    path === 'config/storage-cors/' + other + '.json' ||
    (environment.name === 'production' && path.startsWith('ops/web-reads/'))
  );
}
export const relevant = (environment, definition, files) =>
  files.filter((f) => !inert.test(f) && !otherEnvironment(environment, f) && definition.paths.some((p) => p.test(f)));

/** Git access for a checkout with full history. */
export function repository(cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  const has = (commit) => {
    try {
      git('cat-file', '-e', commit + '^{commit}');
      return true;
    } catch {
      return false;
    }
  };
  /** A live build can come from a branch that no longer exists, so ask for its commit by name. */
  const available = (commit) => {
    if (!COMMIT.test(commit ?? '')) return false;
    if (has(commit)) return true;
    try {
      git('fetch', '--quiet', '--no-tags', 'origin', commit);
    } catch {
      return false;
    }
    return has(commit);
  };
  return {
    git,
    available,
    /** Compares two trees. Undefined when either is unknown, which is not the same as no change. */
    changed(from, to) {
      if (!available(from) || !available(to)) return undefined;
      return git('diff', '--name-only', '--no-renames', '-z', from, to, '--').split('\0').filter(Boolean);
    },
    isAncestor(older, newer) {
      try {
        git('merge-base', '--is-ancestor', older, newer);
        return true;
      } catch (error) {
        if (error.status === 1) return false;
        throw error;
      }
    },
    commits(from, to) {
      return git('log', '--first-parent', '--format=%H%x09%s', from + '..' + to).split('\n').filter(Boolean).map((line) => {
        const [commit, ...subject] = line.split('\t');
        return { commit, subject: subject.join('\t') };
      });
    },
  };
}

/** The commit of each part, or null when it is unknown or changing. */
export const liveCommits = (live) =>
  Object.fromEntries(parts.map((p) => [p.id, live[p.id] && !live[p.id].problem && COMMIT.test(live[p.id].commit ?? '') ? live[p.id].commit : null]));

/** Compare what runs in each part with one commit. `live` maps a part to { commit, problem }.
 * `attempted` is the last commit released there, for parts that cannot name their own. */
export function planParts({ environment, target, live, repo, attempted, force = false, search = false }) {
  if (!COMMIT.test(target)) throw new Error('A release needs one full commit');
  return parts.map((definition) => {
    const { commit = null, problem } = live[definition.id] ?? {};
    const entry = { id: definition.id, name: definition.name, live: commit, action: 'none', reason: 'unchanged', files: [] };
    const files = commit && !problem ? repo.changed(commit, target) : undefined;
    if (!files) {
      entry.reason = problem ?? (commit ? 'the live commit cannot be read' : 'no live commit is recorded');
      entry.backwards = Boolean(attempted) && !(repo.available(attempted) && repo.isAncestor(attempted, target));
    } else {
      entry.files = relevant(environment, definition, files);
      entry.reason = entry.files.length ? 'changed since the live commit' : force ? 'redeployed on request' : 'unchanged';
      if (!entry.files.length && !force) return entry;
      entry.backwards = entry.files.length > 0 && !repo.isAncestor(commit, target);
    }
    const held = environment.held.includes(definition.id) || (definition.id === 'search' && !search);
    // Asking for a full redeployment does not make a separately released part out of date.
    if (held && files && !entry.files.length) return { ...entry, reason: 'unchanged' };
    entry.action = held ? 'held' : 'deploy';
    return entry;
  });
}

/** Newer code calls older rules when going back, so the browser moves first. */
export const deploymentOrder = (plan) => {
  const deploy = plan.filter((p) => p.action === 'deploy');
  return deploy.some((p) => p.backwards) ? deploy.reverse() : deploy;
};

/** Every reason a production release may not start. An empty list means it may. */
export function productionRefusals(plan, { allowRollback = false } = {}) {
  const refusals = [];
  for (const p of plan) {
    if (p.action === 'held')
      refusals.push(
        p.id === 'workers'
          ? `Temporal workers: ${p.reason}. Release them first with scripts/temporal-worker-succession.mjs. ` +
              'If that is done, update the record: node scripts/release-deploy.mjs status --environment production --record'
          : `${p.name}: ${p.reason}. Start again with "include search" once the workers support it.`
      );
    if (p.action !== 'deploy' || !p.backwards) continue;
    if (!part(p.id).rollback)
      refusals.push(`${p.name}: going back is not safe. Revert the change on main and release that commit.`);
    else if (!allowRollback) refusals.push(`${p.name}: production runs a commit that is not part of this one. Allow a rollback to continue.`);
  }
  return refusals;
}
export function unmanagedChanges(files) {
  return unmanaged.map((u) => ({ ...u, changed: files.filter((f) => !inert.test(f) && u.paths.test(f)) }));
}
