import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import imageLoader, { isGoogleProfileImage } from '../loader.ts';

const previousNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'production';
after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});

test('private Firebase images keep their download authorization and encoded path', () => {
  const src = 'https://firebasestorage.googleapis.com/v0/b/project.appspot.com/o/images%2Fphoto%2520name.jpg?alt=media&token=download-token';
  const output = imageLoader({ src, width: 640, quality: 80 });
  const operations = JSON.parse(new URL(output, 'https://example.com').searchParams.get('operations'));
  assert.equal(operations[0].url, src);
  assert.deepEqual(operations[1], { operation: 'resize', width: 640 });
});

test('local static images bypass the processing service', () => {
  assert.equal(imageLoader({ src: '/URM_icon.png', width: 64 }), '/URM_icon.png');
});

for (const project of ['urm-app', 'urm-app-staging', 'unknown', 'urm-app.example.org']) {
  test(`routes image processing safely for ${project}`, (t) => {
    const previous = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    t.after(() => {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
      else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = previous;
    });
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = project;
    const src = 'https://firebasestorage.googleapis.com/v0/b/project.appspot.com/o/photo.jpg?alt=media&token=download-token';
    const url = new URL(imageLoader({ src, width: 100 }), 'https://example.com');
    assert.equal(url.origin + url.pathname, ['urm-app', 'urm-app-staging'].includes(project)
      ? `https://us-central1-${project}.cloudfunctions.net/kit-image-processing-api-handler/process`
      : 'https://example.com/_fah/image/process');
    assert.deepEqual(JSON.parse(url.searchParams.get('operations')), [
      { operation: 'input', type: 'url', url: src },
      { operation: 'resize', width: 100 },
      { operation: 'output', format: 'webp', quality: 75 },
    ]);
  });
}

test('only Google profile thumbnails bypass the avatar processor', () => {
  assert.equal(isGoogleProfileImage('https://lh3.googleusercontent.com/a/abc=s96-c'), true);
  assert.equal(isGoogleProfileImage('https://lh3.googleusercontent.com/a-/abc=s96-c'), true);
  assert.equal(isGoogleProfileImage('https://lh3.googleusercontent.com.evil.test/a/abc'), false);
  assert.equal(isGoogleProfileImage('https://lh3.googleusercontent.com/other/abc'), false);
  assert.equal(isGoogleProfileImage('https://example.com/a/abc'), false);
});
