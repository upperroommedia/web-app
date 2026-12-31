import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDirectMediaBytes } from './authentication';

const ref = { jobId: 'job', projectId: 'project', sermonId: 'sermon', revision: 2, requestVersion: 'v' };
const request = { ref, payload: { youtubeUrl: 'https://youtu.be/abcdefghijk?t=10' } };
const webm = Buffer.alloc(1024);
webm.writeUInt32BE(0x1a45dfa3);
test('direct recovery verifies canonical source and rechecks ownership', async () => {
  let reads = 0;
  const result = await checkDirectMediaBytes(
    ref,
    async () => {
      reads++;
      return structuredClone(request);
    },
    async (url) => {
      assert.equal(url, 'https://www.youtube.com/watch?v=abcdefghijk');
      return webm;
    }
  );
  assert.equal(reads, 2);
  assert.ok(result.ready && result.generation);
});
test('unrelated, stale or invalid requests cannot initiate a download', async () => {
  for (const r of [
    undefined,
    { ...request, ref: { ...ref, revision: 3 } },
    ...[
      '',
      'invalid',
      'https://youtube.com.example/watch?v=abcdefghijk',
      'https://example.org@youtube.com/watch?v=abcdefghijk',
    ].map((youtubeUrl) => ({ ref, payload: { youtubeUrl } })),
  ]) {
    assert.equal(
      (
        await checkDirectMediaBytes(
          ref,
          async () => r,
          async () => assert.fail()
        )
      ).ready,
      false
    );
  }
});
test('metadata, challenge pages and truncated bytes do not unlock acquisition', async () => {
  for (const bytes of [Buffer.from('<html>'.repeat(200)), webm.subarray(0, 10), Buffer.alloc(0)]) {
    assert.equal(
      (
        await checkDirectMediaBytes(
          ref,
          async () => request,
          async () => bytes
        )
      ).ready,
      false
    );
  }
});
test('a source change or removal during a probe invalidates its result', async () => {
  for (const next of [
    undefined,
    { ...request, ref: { ...ref, jobId: 'other' } },
    { ref, payload: { youtubeUrl: 'https://youtu.be/ABCDEFGHIJK' } },
  ]) {
    let first = true;
    assert.equal(
      (
        await checkDirectMediaBytes(
          ref,
          async () => (first ? request : next),
          async () => {
            first = false;
            return webm;
          }
        )
      ).ready,
      false
    );
  }
});
