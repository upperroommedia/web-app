import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostingHash, retainAssets } from '../retain-hosting-assets.mjs';

const popup = '/assets/NewSeriesPopup-4NzvHJC5.js';
const shared = '/assets/shared-12345678.css';
const old = '/assets/font-abcdefgh.woff2';
const manifests = '/web-assets.json';
async function release(t, file) {
  const dir = await mkdtemp(join(tmpdir(), 'hosting-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, file), file);
  await writeFile(join(dir, shared), 'new build');
  return dir;
}
const list = (files) =>
  Object.entries(files).map(([path, bytes]) => ({ path, status: 'ACTIVE', hash: hostingHash(bytes) }));

test('an old tab can open a lazy dialog after release, without copying HTML, covers, maps or shared chunks', async (t) => {
  const dir = await release(t, '/assets/main-abcdefgh.js');
  const previous = {
    [popup]: 'old dialog',
    [shared]: 'existing',
    [old]: 'font',
    '/index.html': 'old html',
    '/assets/cover-12345678.webp': 'cover',
    [popup + '.map']: 'map',
    '/assets/unhashed.js': 'legacy',
  };
  const gets = [];
  assert.equal(
    await retainAssets(dir, list(previous), async (path) => {
      gets.push(path);
      return previous[path];
    }),
    2
  );
  assert.deepEqual(gets.sort(), [popup, old].sort());
  assert.equal(await readFile(join(dir, popup), 'utf8'), 'old dialog');
  assert.equal(await readFile(join(dir, shared), 'utf8'), 'new build');
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, manifests))).current.sort(),
    ['/assets/main-abcdefgh.js', shared].sort()
  );
});

test('a third release keeps the previous two generations and a fourth drops the oldest', async (t) => {
  let files = { [popup]: 'old dialog' };
  for (const i of [2, 3, 4]) {
    const dir = await release(t, '/assets/entry-0000000' + i + '.js');
    await retainAssets(dir, list(files), async (path) => files[path]);
    const paths = (await readdir(join(dir, 'assets'))).map((x) => '/assets/' + x);
    assert.equal(paths.includes(popup), i < 4);
    assert(paths.includes('/assets/entry-00000002.js'));
    files = Object.fromEntries(
      await Promise.all([...paths, manifests].map(async (path) => [path, await readFile(join(dir, path))]))
    );
  }
});

test('a missing chunk, a CDN error document or an altered manifest aborts the release', async (t) => {
  const dir = await release(t, '/assets/main-abcdefgh.js');
  await assert.rejects(
    retainAssets(dir, list({ [popup]: 'expected' }), async () => '<html>'),
    /Unexpected content/
  );
  await assert.rejects(
    retainAssets(dir, list({ [manifests]: 'expected' }), async () => '{}'),
    /Unexpected content/
  );
  const manifest = JSON.stringify({ current: [popup], previous: [] });
  await assert.rejects(
    retainAssets(dir, list({ [manifests]: manifest }), async () => manifest),
    /Invalid asset group/
  );
  await assert.rejects(readFile(join(dir, manifests)), { code: 'ENOENT' });
});

test('never fetches a path outside the immutable application asset directory', async (t) => {
  const dir = await release(t, '/assets/main-abcdefgh.js');
  for (const path of [
    '//other.com/entry-12345678.js',
    '/assets/../entry-12345678.js',
    '/assets/evil-12345678.js.map',
    '/assets/a-12345678.js?x',
  ]) {
    const manifest = JSON.stringify({ current: [path], previous: [] });
    await assert.rejects(
      retainAssets(dir, list({ [manifests]: manifest, [path]: 'test' }), async (p) => {
        assert.equal(p, manifests);
        return manifest;
      }),
      /Invalid asset group/
    );
  }
});
