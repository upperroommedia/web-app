import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = '.github/workflows/staging-selective-deploy.yml';
const yaml = readFileSync(new URL('../../' + workflow, import.meta.url), 'utf8');
const planner = parse(yaml).jobs['detect-changes'].steps.find((step) => step.id === 'detect').run;

test('staging reconciles Actions history with a verified Temporal deployment', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'staging-deployment-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '.');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture'
    );
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  for (const directory of ['.github/workflows', 'apps/web', 'functions/src'])
    mkdirSync(join(cwd, directory), { recursive: true });
  writeFileSync(join(cwd, workflow), yaml.replace('set -euo pipefail', 'echo old-planner'));
  const old = commit();
  writeFileSync(join(cwd, 'storage.rules'), 'deployed');
  writeFileSync(join(cwd, 'functions/src/index.ts'), 'deployed');
  const release = commit();
  writeFileSync(join(cwd, workflow), yaml);
  writeFileSync(join(cwd, 'apps/web/serve.mjs'), 'new UI');
  const web = commit();

  // Run the actual workflow step against local history and fake Actions responses.
  function plan(head, success, force = false) {
    const output = join(cwd, '.git', 'plan');
    writeFileSync(output, '');
    const stub = `curl() {
      if [[ "$*" == *"/jobs?"* ]]; then
        echo '{"jobs":[{"steps":[{"name":"Deploy functions:core","conclusion":"success"}]}]}'
      else
        echo '{"workflow_runs":[{"id":1,"head_sha":"${success}"}]}'
      fi
    }\n`;
    execFileSync(
      'bash',
      ['-c', stub + planner.replace(/controlled_deploy_sha=[0-9a-f]{40}/, 'controlled_deploy_sha=' + release)],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: output,
          GITHUB_TOKEN: 'fake',
          REPOSITORY: 'example/demo',
          WORKFLOW_FILE: 'staging-selective-deploy.yml',
          EVENT_NAME: 'push',
          HEAD_SHA: head,
          BEFORE_SHA: old,
          FORCE_FULL_REDEPLOY: String(force),
          STAGING_SEARCH_RELEASE: '',
        },
      }
    );
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .split('changed_files<<')[0]
        .trim()
        .split('\n')
        .map((line) => line.split('='))
    );
  }

  const first = plan(web, old);
  assert.equal(first.diff_base_sha, release);
  assert.match(first.diff_source, /^verified_temporal_release:/);
  assert.equal(first.deploy_web_app, 'true');
  assert.equal(first.anything_to_firebase_deploy, 'false');
  assert.equal(plan(web, old, true).deploy_functions_core, 'true');
  writeFileSync(join(cwd, 'functions/src/index.ts'), 'new code');
  const functions = commit();
  assert.equal(plan(functions, old).deploy_functions_core, 'true');
  writeFileSync(join(cwd, 'apps/web/serve.mjs'), 'next UI');
  const later = plan(commit(), functions);
  assert.equal(later.diff_base_sha, functions);
  assert.equal(later.anything_to_firebase_deploy, 'false');
  writeFileSync(join(cwd, workflow), yaml.replace('Deploy Storage rules\n', 'Deploy updated Storage rules\n'));
  assert.equal(plan(commit(), old).deploy_firestore, 'true');
});
