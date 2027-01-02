import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { assertCheckoutSource } from './temporal-deploy-source.mjs';
import { providerRuntimeEnvironment } from './provider-runtime-environment.mjs';
import { materializedPackageContents } from './materialize-catalog-for-firebase.mjs';
import {
  firebaseEnvironmentSources,
  flagsForControl,
  upsertFunctionFlags,
  RELEASE_DOMAINS,
} from './temporal-release-lib.mjs';
import { selectLegacyDeployConfig, selectKitDeployConfig } from './create-kit-deploy-config.mjs';
const manifest = {
  functions: [
    { source: 'functions-core', codebase: 'core' },
    { source: 'function-kits/email', kit: 'firestore-send-email' },
    { source: 'function-kits/search', kit: 'firestore-algolia-search' },
  ],
};
const workspace = 'catalog:\n  example: 1.2.3\n';
const packageSource =
  JSON.stringify(
    { name: 'functions-core', dependencies: { example: 'catalog:' }, scripts: { build: 'tsc' } },
    null,
    2
  ) + '\n';
async function fixture(action, { firebase = manifest, sourceFiles = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'temporal-source-provenance-'));
  const git = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    await mkdir(join(root, 'functions-core'));
    await mkdir(join(root, 'functions/src'), { recursive: true });
    await writeFile(join(root, '.gitignore'), 'firebase.legacy.json\nfirebase.kits.json\n/gha-creds-*.json\n');
    await writeFile(join(root, 'firebase.json'), JSON.stringify(firebase));
    await writeFile(join(root, 'pnpm-workspace.yaml'), workspace);
    await writeFile(join(root, 'functions-core/package.json'), packageSource);
    await writeFile(
      join(root, 'functions-core/package-lock.json'),
      JSON.stringify({
        name: 'functions-core',
        lockfileVersion: 3,
        packages: {
          '': { name: 'functions-core', dependencies: { example: '1.2.3' } },
          'node_modules/example': {
            version: '1.2.3',
            resolved: 'https://registry.npmjs.org/example/-/example-1.2.3.tgz',
            integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
          },
        },
      })
    );
    await writeFile(
      join(root, 'functions/src/sentryBuildInfo.ts'),
      'export const sentryBuildGitSha = null as const;\n'
    );
    await writeFile(join(root, 'functions/src/handler.ts'), 'export const original = true;\n');
    for (const entry of Array.isArray(firebase.functions) ? firebase.functions : [firebase.functions]) {
      const source = entry?.source;
      if (!['functions-media', 'functions-image', 'functions-integrations'].includes(source)) continue;
      await mkdir(join(root, source), { recursive: true });
      await writeFile(
        join(root, source, 'package.json'),
        JSON.stringify({ ...JSON.parse(packageSource), name: source })
      );
      await writeFile(
        join(root, source, 'package-lock.json'),
        JSON.stringify({
          name: source,
          lockfileVersion: 3,
          packages: {
            '': { name: source, dependencies: { example: '1.2.3' } },
            'node_modules/example': {
              version: '1.2.3',
              resolved: 'https://registry.npmjs.org/example/-/example-1.2.3.tgz',
              integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
            },
          },
        })
      );
    }
    for (const entry of (Array.isArray(firebase.functions) ? firebase.functions : [firebase.functions]).filter(
      (entry) => entry?.kit
    )) {
      await mkdir(join(root, entry.source), { recursive: true });
      const pkg = { name: entry.kit, version: '1.0.0' };
      await writeFile(join(root, entry.source, 'package.json'), JSON.stringify(pkg));
      await writeFile(
        join(root, entry.source, 'package-lock.json'),
        JSON.stringify({ name: pkg.name, lockfileVersion: 3, packages: { '': pkg } })
      );
    }
    for (const [file, contents] of Object.entries(sourceFiles)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), contents);
    }
    git(['init']);
    git(['add', '.']);
    git([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      'fixture',
    ]);
    await action(root, git(['rev-parse', 'HEAD']), git);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test('Clean pinned source accepts exact catalog/Sentry generation and deterministic ignored Firebase config only', async () => {
  await fixture(async (root, commit) => {
    assert.equal(assertCheckoutSource(root, commit), commit);
    execFileSync(
      process.execPath,
      [new URL('./materialize-catalog-for-firebase.mjs', import.meta.url).pathname, 'functions-core/package.json'],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    assert.equal(
      await readFile(join(root, 'functions-core/package.json'), 'utf8'),
      materializedPackageContents(packageSource, workspace)
    );
    await writeFile(
      join(root, 'functions/src/sentryBuildInfo.ts'),
      `export const sentryBuildGitSha = '${commit}' as const;\n`
    );
    await writeFile(
      join(root, 'firebase.legacy.json'),
      JSON.stringify(selectLegacyDeployConfig(manifest), null, 2) + '\n'
    );
    await writeFile(
      join(root, 'firebase.kits.json'),
      JSON.stringify(selectKitDeployConfig(manifest, { withoutSearch: true }), null, 2) + '\n'
    );
    assert.equal(assertCheckoutSource(root, commit), commit);
    await writeFile(
      join(root, 'firebase.kits.json'),
      JSON.stringify(selectKitDeployConfig(manifest, { onlySearch: true }), null, 2) + '\n'
    );
    assert.equal(assertCheckoutSource(root, commit), commit);
    const changed = JSON.parse(await readFile(join(root, 'functions-core/package.json'), 'utf8'));
    changed.scripts.build = 'run-arbitrary-source';
    await writeFile(join(root, 'functions-core/package.json'), JSON.stringify(changed, null, 2) + '\n');
    assert.throws(() => assertCheckoutSource(root, commit), /source differs/);
  });
});
test('Dirty backend, catalog, staged source, untracked source and deleted/symlink source cannot claim pinned commit', async () => {
  for (const change of ['backend', 'catalog', 'staged', 'untracked', 'deleted', 'symlink']) {
    await fixture(async (root, commit, git) => {
      const path = join(root, 'functions/src/handler.ts');
      if (change === 'backend' || change === 'staged') await writeFile(path, 'export const dirty = true;\n');
      if (change === 'catalog') await writeFile(join(root, 'pnpm-workspace.yaml'), 'catalog:\n  example: 9.9.9\n');
      if (change === 'staged') git(['add', '.']);
      if (change === 'untracked')
        await writeFile(join(root, 'functions/src/injected.ts'), 'export const injected = true;');
      if (change === 'deleted' || change === 'symlink') await rm(path);
      if (change === 'symlink') await symlink('/etc/hosts', path);
      assert.throws(() => assertCheckoutSource(root, commit));
    });
  }
});
test('Wrong Sentry SHA, added code, and altered generated deployment config are rejected', async () => {
  for (const change of ['sha', 'code', 'config'])
    await fixture(async (root, commit) => {
      if (change === 'sha')
        await writeFile(
          join(root, 'functions/src/sentryBuildInfo.ts'),
          `export const sentryBuildGitSha = '${'f'.repeat(40)}' as const;\n`
        );
      if (change === 'code')
        await writeFile(
          join(root, 'functions/src/sentryBuildInfo.ts'),
          `export const sentryBuildGitSha = '${commit}' as const;\nthrow new Error('injected');\n`
        );
      if (change === 'config')
        await writeFile(
          join(root, 'firebase.legacy.json'),
          JSON.stringify({ ...selectLegacyDeployConfig(manifest), hosting: { public: 'other' } }, null, 2) + '\n'
        );
      assert.throws(() => assertCheckoutSource(root, commit));
    });
});

test('Actual Firebase source surface permits exact current-project control generation and root OIDC artifact, rejects env tampering/cross-project flags', async () => {
  const actualManifest = JSON.parse(await readFile(new URL('../firebase.json', import.meta.url), 'utf8'));
  const generatedControl = {
    schemaVersion: 1,
    revision: 4,
    releaseId: 'reviewed',
    admission: 'paused',
    domains: Object.fromEntries(RELEASE_DOMAINS.map((domain) => [domain, { owner: 'temporal', admission: 'paused' }])),
  };
  for (const project of ['urm-app-staging', 'urm-app']) {
    const sources = firebaseEnvironmentSources(actualManifest, project);
    assert.ok(sources.length >= 6);
    assert.ok(sources.every((source) => source !== '.' && !source.startsWith('../')));
    const sourceFiles = Object.fromEntries(
      sources.map((source) => [
        `${source}/.env.${project}`,
        '# Reviewed provider settings\nEXISTING_PROVIDER_SETTING=retained\n',
      ])
    );
    // Use the actual committed instance baselines where the repository tracks them;
    // ignored codebase env files use harmless fixture provider settings.
    for (const file of Object.keys(sourceFiles)) {
      try {
        sourceFiles[file] = execFileSync('git', ['show', `HEAD:${file}`], {
          cwd: new URL('..', import.meta.url).pathname,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {}
    }
    await fixture(
      async (root, commit, git) => {
        await writeFile(join(root, 'gha-creds-fixture.json'), '{"type":"external_account"}');
        for (const [file, original] of Object.entries(sourceFiles))
          await writeFile(
            join(root, file),
            upsertFunctionFlags(original, {
              ...flagsForControl(generatedControl),
              ...providerRuntimeEnvironment(project),
              TEMPORAL_RELEASE_COMMIT: commit,
            })
          );
        const options = { project, control: generatedControl };
        const legacyControl = {
          ...generatedControl,
          domains: Object.fromEntries(
            RELEASE_DOMAINS.map((domain) => [domain, { owner: 'legacy', admission: 'paused' }])
          ),
        };
        for (const [file, original] of Object.entries(sourceFiles))
          await writeFile(
            join(root, file),
            upsertFunctionFlags(original, {
              ...flagsForControl(legacyControl),
              ...providerRuntimeEnvironment(project),
              TEMPORAL_RELEASE_COMMIT: commit,
            })
          );
        assert.equal(assertCheckoutSource(root, commit, { project, control: legacyControl }), commit);
        assert.throws(() => assertCheckoutSource(root, commit, options), /source differs/);
        // Operator explicitly verifies prior output, restores only these reviewed tracked paths,
        // then the postownership command regenerates them under current private control.
        git(['restore', '--source', commit, '--worktree', '--', ...Object.keys(sourceFiles)]);
        assert.equal(assertCheckoutSource(root, commit, options), commit);
        for (const [file, original] of Object.entries(sourceFiles))
          await writeFile(
            join(root, file),
            upsertFunctionFlags(original, {
              ...flagsForControl(generatedControl),
              ...providerRuntimeEnvironment(project),
              TEMPORAL_RELEASE_COMMIT: commit,
            })
          );

        assert.equal(assertCheckoutSource(root, commit, options), commit);
        assert.throws(() =>
          assertCheckoutSource(root, commit, {
            project: project === 'urm-app' ? 'urm-app-staging' : 'urm-app',
            control: generatedControl,
          })
        );
        const first = Object.keys(sourceFiles)[0],
          generated = await readFile(join(root, first), 'utf8');
        for (const changed of [
          generated.replace('EXISTING_PROVIDER_SETTING=retained', 'EXISTING_PROVIDER_SETTING=injected'),
          generated.replace('TASK_ORCHESTRATOR_MEDIA=temporal', 'TASK_ORCHESTRATOR_MEDIA=legacy'),
          generated.replace(commit, 'f'.repeat(40)),
        ]) {
          await writeFile(join(root, first), changed);
          assert.throws(() => assertCheckoutSource(root, commit, options), /source differs/);
        }
        await writeFile(join(root, first), generated);
        await writeFile(join(root, 'other-credential.json'), '{}');
        assert.throws(() => assertCheckoutSource(root, commit, options), /Untracked deployment source/);
      },
      { firebase: actualManifest, sourceFiles }
    );
  }
});
test('Google OIDC root artifact is narrowly excluded from source and every applicable Docker context', async () => {
  for (const file of ['.gitignore', '.dockerignore', 'apps/temporal-worker/Dockerfile.dockerignore'])
    assert.match(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'), /^\/gha-creds-\*\.json$/m);
});

test('Deployment source refuses absent, modified and stale npm locks even before materialization', async () => {
  for (const change of ['missing', 'modified', 'stale-root'])
    await fixture(async (root, commit, git) => {
      const file = join(root, 'functions-core/package-lock.json');
      if (change === 'missing') await rm(file);
      else if (change === 'modified') await writeFile(file, (await readFile(file, 'utf8')) + '\n');
      else {
        const lock = JSON.parse(await readFile(file, 'utf8'));
        lock.packages[''].dependencies.example = '9.9.9';
        await writeFile(file, JSON.stringify(lock));
        git(['add', '.']);
        git([
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-m',
          'stale-lock',
        ]);
        commit = git(['rev-parse', 'HEAD']);
      }
      assert.throws(() => assertCheckoutSource(root, commit));
    });
});

test('kit deployment locks are immutable even when source/config metadata is otherwise clean', async () => {
  for (const change of ['modified', 'missing', 'symlink']) {
    await fixture(async (root, commit) => {
      const file = join(root, 'function-kits/email/package-lock.json');
      if (change === 'modified') await writeFile(file, '{}');
      else {
        await rm(file);
        if (change === 'symlink') await symlink('../search/package-lock.json', file);
      }
      assert.throws(() => assertCheckoutSource(root, commit), /package-lock.json/);
    });
  }
});

test('staging search env generation needs an explicit matching reviewed release and cannot silently join broad deploys', async () => {
  const file = 'function-kits/search/config-sermons/.env.urm-app-staging';
  const firebase = {
    functions: [
      { source: 'functions-core', codebase: 'core' },
      { kit: 'firestore-send-email', source: 'function-kits/email' },
      {
        kit: 'firestore-algolia-search',
        source: 'function-kits/search',
        instances: { 'sermons-index': 'function-kits/search/config-sermons' },
      },
    ],
  };
  await fixture(
    async (root, commit) => {
      const control = {
        schemaVersion: 1,
        revision: 4,
        releaseId: 'reviewed',
        admission: 'paused',
        domains: Object.fromEntries(
          RELEASE_DOMAINS.map((domain) => [domain, { owner: 'temporal', admission: 'paused' }])
        ),
      };
      const release = {
        projectId: 'urm-app-staging',
        environment: 'staging',
        mode: 'initial-cutover',
        domains: ['search'],
        compatibilityCommit: commit,
        releaseId: control.releaseId,
      };
      await writeFile(
        join(root, file),
        upsertFunctionFlags('# Provider settings\n', {
          ...flagsForControl(control),
          ...providerRuntimeEnvironment('urm-app-staging'),
          TEMPORAL_RELEASE_COMMIT: commit,
        })
      );
      const options = { project: 'urm-app-staging', control, release, includeStagingSearch: true };
      assert.equal(assertCheckoutSource(root, commit, options), commit);
      assert.throws(
        () => assertCheckoutSource(root, commit, { project: 'urm-app-staging', control }),
        /source differs/
      );
      assert.throws(
        () => assertCheckoutSource(root, commit, { ...options, release: { ...release, releaseId: 'other' } }),
        /exact active reviewed/
      );
      // An ordinary deployment, once nothing is paused.
      const open = {
        ...control,
        admission: 'open',
        domains: Object.fromEntries(RELEASE_DOMAINS.map((d) => [d, { owner: 'temporal', admission: 'open' }])),
      };
      await writeFile(
        join(root, file),
        upsertFunctionFlags('# Provider settings\n', {
          ...flagsForControl(open),
          ...providerRuntimeEnvironment('urm-app-staging'),
          TEMPORAL_RELEASE_COMMIT: commit,
        })
      );
      const ordinary = { project: 'urm-app-staging', control: open, includeStagingSearch: true };
      assert.equal(assertCheckoutSource(root, commit, ordinary), commit);
      assert.throws(() => assertCheckoutSource(root, commit, { ...ordinary, includeStagingSearch: false }), /source differs/);
    },
    { firebase, sourceFiles: { [file]: '# Provider settings\n' } }
  );
});

test('staging generated kit configs cannot include search without the exact explicit release opt-in', async () => {
  await fixture(async (root, commit) => {
    const control = {
      schemaVersion: 1,
      revision: 4,
      releaseId: 'reviewed',
      admission: 'paused',
      domains: Object.fromEntries(
        RELEASE_DOMAINS.map((domain) => [domain, { owner: 'temporal', admission: 'paused' }])
      ),
    };
    const release = {
      projectId: 'urm-app-staging',
      environment: 'staging',
      mode: 'initial-cutover',
      domains: ['search'],
      compatibilityCommit: commit,
      releaseId: control.releaseId,
    };
    for (const selection of [{ onlySearch: true }, {}]) {
      await writeFile(
        join(root, 'firebase.kits.json'),
        JSON.stringify(selectKitDeployConfig(manifest, selection), null, 2) + '\n'
      );
      assert.throws(
        () => assertCheckoutSource(root, commit, { project: 'urm-app-staging', control }),
        /Generated deployment config/
      );
      assert.throws(
        () => assertCheckoutSource(root, commit, { project: 'urm-app-staging', control, includeStagingSearch: true }),
        /exact active reviewed/
      );
      assert.throws(
        () =>
          assertCheckoutSource(root, commit, {
            project: 'urm-app-staging',
            control,
            includeStagingSearch: true,
            release: { ...release, releaseId: 'other' },
          }),
        /exact active reviewed/
      );
      assert.equal(
        assertCheckoutSource(root, commit, {
          project: 'urm-app-staging',
          control,
          includeStagingSearch: true,
          release,
        }),
        commit
      );
      assert.equal(assertCheckoutSource(root, commit, { project: 'urm-app', control }), commit);
    }
    await writeFile(
      join(root, 'firebase.kits.json'),
      JSON.stringify(selectKitDeployConfig(manifest, { withoutSearch: true }), null, 2) + '\n'
    );
    assert.equal(assertCheckoutSource(root, commit, { project: 'urm-app-staging', control }), commit);
  });
});
