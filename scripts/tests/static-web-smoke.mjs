import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

export async function verifyStaticHosting(origin) {
  const { hostname } = new URL(origin);
  assert.equal(hostname, '127.0.0.1');
  const get = (path) => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const manifest = JSON.parse(
    await readFile(new URL('../../apps/web/output/vite-manifest.json', import.meta.url), 'utf8')
  );
  const shell = await readFile(new URL('../../apps/web/dist/index.html', import.meta.url), 'utf8');
  const pages = Object.keys(manifest).filter((key) => key.startsWith('pages/') && key.endsWith('.tsx'));
  const files = await readdir(new URL('../../apps/web/pages/', import.meta.url), { recursive: true });
  const pageFiles = files.filter((path) => path.endsWith('.tsx')).map((path) => 'pages/' + path);
  assert.deepEqual(pages.sort(), pageFiles.sort(), 'Each page must have a lazy route');
  for (const path of [
    ...pages.map(
      (page) =>
        page
          .slice('pages'.length, -4)
          .replace(/\/index$/, '')
          .replace(/\[[^/]+?\]/g, 'sample') || '/'
    ),
    '/uploader',
    '/login?callbackurl=%2Fadmin%2Fsermons',
  ]) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), shell, path);
    assert.match(response.headers.get('cache-control') ?? '', /must-revalidate/, path);
    // Client-side navigation can reach the trimmer from any initial shell route.
    assert.equal(response.headers.get('referrer-policy'), 'strict-origin', path);
    assert.match(response.headers.get('x-robots-tag') ?? '', /noindex/, path);
  }
  const redirect = await get('/admin');
  assert.equal(redirect.status, 301);
  assert.equal(new URL(redirect.headers.get('location'), origin).pathname, '/admin/sermons');
  const script = await get('/' + manifest['index.html'].file);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('cache-control') ?? '', /31536000.*immutable/);
  await script.body?.cancel();
  for (const path of [
    '/api/uploadFile',
    '/api/editSermon',
    '/api/debug/trimmer',
    '/assets/unknown.js',
    '/.env',
    '/.vite/manifest.json',
    '/serve.mjs',
  ]) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
}

if (process.argv.includes('--hosting-emulator')) await verifyStaticHosting('http://127.0.0.1:5502');
