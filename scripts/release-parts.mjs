// What a release consists of, and how to decide what one commit still has to deploy.
// Nothing here talks to GitHub or Google. The live commit of each part comes from
// release-live.mjs, never from the push that started a run.
import { execFileSync } from 'node:child_process';

export const COMMIT = /^[a-f0-9]{40}$/;
/** In full, because a tag can be named main or origin/main, and Git prefers tags. */
export const MAIN = 'refs/remotes/origin/main';
export const SEARCH_KIT = 'function-kits/firestore-algolia-search/';

const environments = {
  staging: {
    project: 'urm-app-staging',
    githubEnvironment: 'staging',
    hostingSite: 'urm-app-staging',
    bucket: 'urm-app-staging.firebasestorage.app',
    webTarget: 'staging',
    held: ['workers'],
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
  /(^|\/)(test|tests|__tests__|__mocks__)\/|\.(test|spec|tear)\.[cm]?[jt]sx?$|(^|\/)jest\.config\.[cm]?js$|\.md$|^functions\/src\/sentryBuildInfo\.ts$/;
const backendTooling =
  /^(firebase\.json|\.firebaserc|scripts\/(temporal-deploy-guard|temporal-function-env|materialize-catalog-for-firebase|write-sentry-build-info|create-kit-deploy-config)\.mjs|scripts\/firebase-deploy-with-quota-retry\.sh)$|^\.github\/actions\/setup-backend-deploy\//;
const workspace = /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.json|turbo\.json)$|^patches\//;
const packages = /^packages\/(contracts|shared|orchestration)\//;
const functionSource = /^(functions\/(src\/|package\.json$|tsconfig)|apps\/web\/(firebase|shared|types)\/)/;
// The shared source in functions/src imports these two, so every codebase contains them.
const bridged = [/^functions-media\/src\/temporal\//, /^function-kits\/firestore-send-email\/src\//];
const codebase = (name) => [new RegExp('^functions-' + name + '/'), functionSource, ...bridged, packages, workspace, backendTooling];

/** In the order they are deployed. Rules and indexes only add what new code needs, so they go
 * first. The browser goes last, because it calls everything else. */
export const parts = [
  { id: 'firestore', name: 'Firestore rules and indexes', paths: [/^firestore\.(rules|indexes\.json)$/, backendTooling], rollback: false },
  { id: 'database', name: 'Realtime Database rules', paths: [/^database\.rules\.json$/, backendTooling], rollback: false },
  { id: 'storage', name: 'Storage rules and CORS', paths: [/^storage\.rules$/, /^config\/storage-cors\//, backendTooling], rollback: false },
  {
    // Released by scripts/temporal-worker-succession.mjs. The image is built from this source.
    // A test compares these paths with the files that the compiler reads.
    id: 'workers',
    name: 'Temporal workers',
    paths: [
      /^apps\/(temporal-worker|process-audio)\//,
      /^functions\/(src\/|package\.json$|tsconfig)/,
      /^functions-media\/src\/temporal\//,
      /^function-kits\/(firestore-send-email|firestore-algolia-search)\/(src\/|package(-lock)?\.json$|tsconfig)/,
      /^ops\/temporal\/request-workers\/((service|router|resources)\.cjs|production\.mjs)$/,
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
    note: 'released by hand, see apps/process-audio/README.md',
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
    /** The last one of these commits on main, or undefined. */
    newest(commits) {
      const on = commits.filter((c) => this.onMain(c));
      return on.reduce((best, c) => (this.isAncestor(best, c) ? c : best), on[0]);
    },
    onMain: (commit) => available(commit) && git('merge-base', commit, MAIN).trim() === commit,
    /** The files that one merge into main changed. */
    merged: (commit) => git('diff', '--name-only', '--no-renames', '-z', commit + '^1', commit, '--').split('\0').filter(Boolean),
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

/** For parts without one commit: every version that they can be running, if that is known. */
export const unsettledCommits = (live) =>
  Object.fromEntries(parts.filter((p) => live[p.id]?.problem && live[p.id].commits).map((p) => [p.id, [...live[p.id].commits].sort()]));

/** The merges between two commits, in either direction, that changed a part. */
const mergesOf = (environment, definition, repo, from, to) =>
  [...repo.commits(from, to), ...repo.commits(to, from)].filter((c) => relevant(environment, definition, repo.merged(c.commit)).length);
/** The same for a part that can be running one of several versions. */
const mergesOfPart = (environment, entry, repo, target) => {
  const merges = (entry.known ? [entry.live] : entry.commits).flatMap((c) => mergesOf(environment, part(entry.id), repo, c, target));
  return [...new Map(merges.map((m) => [m.commit, m])).values()];
};
const named = (merges) => merges.map((m) => `"${m.subject}" (${m.commit.slice(0, 8)})`).join(', ');
const searchCode = /search|algolia/i;
const indexContent = /(^|\/)(staging-search\.json|records\.ts|config-[^/]+\/\.env\.[^/]+)$/;

/** Search sends work that the search worker must understand, so it never goes first. */
function searchWaits({ environment, target, repo, search, workers }) {
  if (!workers.live || !workers.known) return 'the live worker build is not known';
  if (workers.files.some((f) => searchCode.test(f))) return 'it needs a worker build that is not live yet';
  if (!search.known && !search.commits) return workers.files.length ? 'it may need a worker build that is not live yet' : undefined;
  const pending = new Set(mergesOf(environment, part('workers'), repo, workers.live, target).map((m) => m.commit));
  const shared = workers.files.length ? mergesOfPart(environment, search, repo, target).filter((m) => pending.has(m.commit)) : [];
  return shared.length ? `it needs the worker change in ${named(shared)}` : undefined;
}

/** Compare what runs in each part with one commit. `live` maps a part to { commit, problem }, and
 * for search also `blocked`. `attempted` is the last commit released there, for parts that cannot
 * name their own. A part that stopped halfway has no commit, but it can list `commits`, all versions
 * that may be running in it. Actions: none, deploy, held (released elsewhere) and waiting. */
export function planParts({ environment, target, live, repo, attempted, force = false }) {
  if (!COMMIT.test(target)) throw new Error('A release needs one full commit');
  const plan = parts.map((definition) => {
    const { commit = null, problem } = live[definition.id] ?? {};
    const entry = { id: definition.id, name: definition.name, live: commit, action: 'none', reason: 'unchanged', files: [], known: true };
    const files = commit && !problem ? repo.changed(commit, target) : undefined;
    const held = environment.held.includes(definition.id);
    if (!files) {
      entry.known = false;
      entry.reason = problem ?? (commit ? 'the live commit cannot be read' : 'no live commit is recorded');
      const { commits } = live[definition.id] ?? {};
      const differences = problem && commits?.length ? commits.map((c) => repo.changed(c, target)) : [undefined];
      if (differences.every(Boolean)) {
        entry.commits = commits;
        entry.files = [...new Set(differences.flatMap((files) => relevant(environment, definition, files)))];
        entry.backwards = commits.some((c, i) => relevant(environment, definition, differences[i]).length > 0 && !repo.isAncestor(c, target));
      } else entry.backwards = Boolean(attempted) && !(repo.available(attempted) && repo.isAncestor(attempted, target));
    } else {
      entry.files = relevant(environment, definition, files);
      // Asking for a full redeployment does not make a separately released part out of date.
      if (!entry.files.length && (!force || held)) return entry;
      entry.reason = entry.files.length ? 'changed since the live commit' : 'redeployed on request';
      entry.backwards = entry.files.length > 0 && !repo.isAncestor(commit, target);
    }
    entry.action = held ? 'held' : 'deploy';
    return entry;
  });
  const search = plan.find((p) => p.id === 'search');
  if (search.action === 'deploy') {
    const waits = live.search?.blocked ?? searchWaits({ environment, target, repo, search, workers: plan.find((p) => p.id === 'workers') });
    if (waits) Object.assign(search, { action: 'waiting', reason: waits });
    else if (search.files.some((f) => indexContent.test(f))) search.reason += '. Index contents may differ, so an operator should compare and rebuild it';
  }
  return plan;
}

/** What production would get, and every reason it may not. Production may only run a combination
 * of versions that staging ran together. `staging` is what staging ran with `target`. A part that
 * staging had not brought to `target` is left out: production must already run it the way staging
 * did, and no merge that is released may also have changed it. */
export function planRelease({ target, live, staging, repo, attempted, allowRollback = false }) {
  const environment = releaseEnvironment('production');
  const staged = releaseEnvironment('staging');
  const plan = planParts({ environment, target, live, repo, attempted });
  const refusals = [];
  for (const p of plan) {
    const definition = part(p.id);
    const ran = staging[p.id];
    const behind = COMMIT.test(ran ?? '') ? repo.changed(ran, target) : undefined;
    if (!behind) {
      refusals.push(`${p.name}: it is not known which version staging ran.`);
      continue;
    }
    if (relevant(staged, definition, behind).length && !repo.isAncestor(ran, target)) {
      refusals.push(`${p.name}: staging ran ${ran.slice(0, 8)}, which is not part of this commit.`);
      continue;
    }
    // Compared by content: another commit with the same files for this part is the same version.
    const apart = p.known ? repo.changed(p.live, ran) : undefined;
    const same = Boolean(apart) && !relevant(environment, definition, apart).length;
    // Production's own search settings never reach staging, so they can wait there without being behind.
    if (!relevant(staged, definition, behind).length && !(same && p.action === 'waiting')) {
      if (p.action === 'held' && p.backwards) refusals.push(`${p.name}: production runs a newer build than staging ran this commit with.`);
      else if (p.action === 'held')
        refusals.push(
          `${p.name}: ${p.reason}. Staging ran this commit with a newer build than production has. ` +
            'Release them first with scripts/temporal-worker-succession.mjs. If that is done, update the record: ' +
            'node scripts/release-deploy.mjs status --environment production --record'
        );
      if (p.action === 'waiting') refusals.push(`${p.name}: ${p.reason}.`);
      continue;
    }
    if (!apart) refusals.push(`${p.name}: ${p.reason}, and staging ran an older version than this commit.`);
    else if (!same)
      refusals.push(`${p.name}: production runs ${p.live.slice(0, 8)}, but staging ran this commit with ${ran.slice(0, 8)}. Staging never ran this combination.`);
    else if (p.action !== 'none') {
      const merges = mergesOf(environment, definition, repo, ran, target);
      Object.assign(p, { action: 'left', left: merges, reason: 'staging does not run the newer version yet' });
    }
  }
  const left = plan.filter((p) => p.action === 'left');
  for (const p of plan.filter((q) => q.action === 'deploy')) {
    if (left.length && !p.known && !p.commits) {
      refusals.push(`${p.name}: ${p.reason}, so it cannot be shown to be independent of ${left.map((l) => l.name).join(' and ')}.`);
      continue;
    }
    for (const l of left) {
      const both = mergesOfPart(environment, p, repo, target).filter((m) => l.left.some((n) => n.commit === m.commit));
      if (both.length) refusals.push(`${p.name}: ${named(both)} also changed ${l.name}, which staging does not run yet.`);
    }
  }
  for (const p of plan) {
    if (p.action !== 'deploy' || !p.backwards) continue;
    if (!part(p.id).rollback)
      refusals.push(`${p.name}: going back is not safe. Revert the change on main and release that commit.`);
    else if (!allowRollback) refusals.push(`${p.name}: production runs a commit that is not part of this one. Allow a rollback to continue.`);
  }
  return { plan, refusals };
}

/** The live functions of every part, by codebase, for the release record. */
export const liveFunctions = (live) => Object.assign({}, ...parts.map((p) => live[p.id]?.functions ?? {}));
/** Newer code calls older rules when going back, so the browser moves first. */
export const deploymentOrder = (plan) => {
  const deploy = plan.filter((p) => p.action === 'deploy');
  return deploy.some((p) => p.backwards) ? deploy.reverse() : deploy;
};

export function unmanagedChanges(files) {
  return unmanaged.map((u) => ({ ...u, changed: files.filter((f) => !inert.test(f) && u.paths.test(f)) }));
}
