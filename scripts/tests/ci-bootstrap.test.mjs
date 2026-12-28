import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { groupNames } from '../validate-application-parallel.mjs';

test('partial retries refresh only missing groups from this run and attempt across pages', () => {
  const prefix = 'application-group-123-2-';
  const plan = (...pages) =>
    JSON.parse(
      execFileSync(
        'jq',
        [
          '-ce',
          '--argjson',
          'groups',
          JSON.stringify(groupNames),
          '--arg',
          'prefix',
          prefix,
          '-f',
          'scripts/missing-validation-groups.jq',
        ],
        {
          input: JSON.stringify(pages.map((artifacts) => ({ artifacts }))),
        }
      )
    );
  const reports = groupNames.map((group) => ({ name: prefix + group, expired: false }));
  assert.deepEqual(plan([]), groupNames);
  assert.deepEqual(plan(reports.slice(0, 2), reports.slice(2)), []);
  assert.deepEqual(
    plan(
      [
        { name: 'application-group-123-1-' + groupNames[1], expired: false },
        { name: 'application-group-321-2-' + groupNames[2], expired: false },
        { ...reports[3], expired: true },
      ],
      [reports[0]]
    ),
    groupNames.slice(1)
  );
});

test('a corrupt static tool is rejected before execution or privileged installation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'curl'), '#!/bin/bash\nprintf corrupt > "${@: -2:1}"\n', { mode: 0o755 });
  writeFileSync(join(dir, 'sudo'), '#!/bin/bash\necho unexpected-install >&2\nexit 1\n', { mode: 0o755 });
  const result = spawnSync('bash', ['scripts/setup-ci-ffmpeg.sh'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: dir + ':' + process.env.PATH },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ffmpeg.gz: FAILED/);
  assert.match(result.stdout, /ffprobe.gz: FAILED/);
  assert.doesNotMatch(result.stderr, /unexpected-install|gzip:/);
});
