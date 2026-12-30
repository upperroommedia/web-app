// A browser can request a lazy chunk long after it loaded the HTML shell.
// Firebase Hosting replaces the entire file set at each release. Keep two
// prior asset sets without ever carrying forward HTML, data or source maps.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const inventory = '/web-assets.json';
const asset = /^\/assets\/[A-Za-z0-9_.$-]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2)$/;
const site = 'urm-app-staging';
const limit = 12 * 1024 * 1024;

// Match firebase-tools' default Hosting uploader. The live version's
// authenticated inventory pins the content retrieved from the public CDN.
export const hostingHash = (bytes) =>
  createHash('sha256')
    .update(gzipSync(bytes, { level: 9 }))
    .digest('hex');

async function download(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
      assert.equal(response.status, 200, 'Could not read Hosting path ' + new URL(url).pathname);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length > 0 && bytes.length <= limit);
      return bytes;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 800));
    }
  }
}

async function liveFiles() {
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
  const api = async (path) =>
    JSON.parse(
      await download('https://firebasehosting.googleapis.com/v1beta1/' + path, {
        Authorization: 'Bearer ' + token,
        'X-Goog-User-Project': site,
      })
    );
  const { releases } = await api('sites/' + site + '/releases?pageSize=1');
  const version = releases[0].version.name;
  assert.match(version, /^sites\/urm-app-staging\/versions\/[a-zA-Z0-9_-]+$/);
  let pageToken;
  const files = [];
  do {
    const response = await api(
      version + '/files?pageSize=1000' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '')
    );
    files.push(...response.files);
    pageToken = response.nextPageToken;
  } while (pageToken);
  return files;
}

export async function retainAssets(dir, files, get) {
  const current = (await readdir(join(dir, 'assets')))
    .map((name) => '/assets/' + name)
    .filter((path) => asset.test(path))
    .sort();
  assert(current.length > 0, 'Missing new Vite assets');
  const hashes = new Map(files.filter((f) => f.status === 'ACTIVE').map((f) => [f.path, f.hash]));
  const verified = async (path) => {
    assert(hashes.has(path), 'Missing file in live Hosting inventory');
    const bytes = await get(path);
    assert.equal(hostingHash(bytes), hashes.get(path), 'Unexpected content for ' + path);
    return bytes;
  };
  // The first rollout after introducing this manifest has just one live set.
  const previous = hashes.has(inventory)
    ? JSON.parse(await verified(inventory))
    : { current: [...hashes.keys()].filter((path) => asset.test(path)).sort(), previous: [] };
  for (const group of [previous.current, previous.previous]) {
    assert(
      Array.isArray(group) && group.every((path) => typeof path === 'string' && asset.test(path) && hashes.has(path)),
      'Invalid asset group in live Hosting inventory'
    );
  }
  assert(previous.current.length > 0);
  const missing = [...new Set([...previous.current, ...previous.previous])].filter((path) => !current.includes(path));
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < missing.length) {
        const path = missing[next++];
        const bytes = await verified(path);
        await writeFile(join(dir, path), bytes, { flag: 'wx' });
      }
    })
  );
  await writeFile(join(dir, inventory), JSON.stringify({ current, previous: previous.current }), { flag: 'wx' });
  return missing.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const retained = await retainAssets('apps/web/dist', await liveFiles(), (path) =>
    download('https://' + site + '.web.app' + path)
  );
  console.log('Retained ' + retained + ' verified immutable assets for open staging tabs.');
}
