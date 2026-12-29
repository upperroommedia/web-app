import test from 'node:test';
import assert from 'node:assert/strict';
import { publicCover, thumbnail } from '../build-staging-thumbnails.mjs';
const url = 'https://storage.googleapis.com/urm-app-images/speaker-images%2Fphoto';
test('only public speaker art from known buckets can enter a staging release', async () => {
  assert(publicCover(url));
  assert(publicCover(url.replace('app-images', 'app-staging-images')));
  for (const other of [
    url + '?token=x',
    url + '#x',
    url.replace('speaker-images', 'private'),
    url.replace('googleapis.com', 'googleapis.com.evil'),
    url.replace('storage.', 'user@storage.'),
    url.replace('urm-app-images', 'third-party'),
    url.replace('%2Fphoto', '/../private'),
  ]) {
    assert.equal(await thumbnail(other, () => assert.fail('unexpected fetch')), undefined);
  }
});
test('protected, redirected, oversized and changed originals are never copied', async () => {
  const headers = {
    'cache-control': 'public, max-age=3600',
    'content-length': '4',
    'content-type': 'image/jpeg',
    etag: '"v1"',
  };
  for (const change of [
    { 'cache-control': 'private' },
    { 'content-length': '999999999' },
    { 'content-type': 'image/svg+xml' },
    { etag: '' },
  ]) {
    assert.equal(
      await thumbnail(url, async (_, o) => {
        assert.equal(o.method, 'HEAD');
        return new Response(null, { headers: { ...headers, ...change } });
      }),
      undefined
    );
  }
  assert.equal(
    await thumbnail(url, async (_, o) => {
      assert.equal(o.redirect, 'error');
      assert.equal(o.credentials, 'omit');
      if (o.method === 'HEAD') return new Response(null, { headers });
      assert.equal(o.headers['if-match'], '"v1"');
      return new Response('test', { headers: { ...headers, etag: '"v2"' } });
    }),
    undefined
  );
});
test('legacy Firebase covers are fetched anonymously and only within the public namespace', async () => {
  const base = 'https://firebasestorage.googleapis.com/v0/b/urm-app-staging-images/o/';
  const suffix = '?alt=media&token=secret';
  for (const path of [
    'durable-image-sources%2Fx',
    'speaker-images%2F..%2Fx',
    'speaker-images%2F%252F',
    'speaker-request-images%2Fx',
  ]) {
    assert.equal(await thumbnail(base + path + suffix, () => assert.fail('private fetch')), undefined);
  }
  let calls = 0;
  await thumbnail(base + 'speaker-images%2Ftest' + suffix, async (url, opts) => {
    calls++;
    assert.equal(url, base + 'speaker-images%2Ftest?alt=media');
    assert.equal(opts.credentials, 'omit');
    return new Response(null, { status: 403 });
  });
  assert.equal(calls, 1);
});
