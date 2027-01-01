import {
  imageVariantPath,
  imageVariantSet,
  isPublicImagePath,
  isSubsplashImage,
  publicImageSource,
} from '@upperroom/shared/shared/imageVariants';

const own = 'urm-app-images';
const image = (downloadLink?: string, dateAddedMillis: unknown = 1700000000000, id = 'image-1') => ({
  id,
  downloadLink,
  dateAddedMillis: dateAddedMillis as number,
});
const firebase = (path: string) =>
  'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/' +
  encodeURIComponent(path) +
  '?alt=media&token=secret-token';

test.each([
  ['a tokenised Firebase link', firebase('speaker-images/My Cover, (1)-wide.jpeg'), 'My Cover, (1)-wide.jpeg'],
  ['a plain Storage link', 'https://storage.googleapis.com/urm-app-images/speaker-images/a-wide.png', 'a-wide.png'],
  ['an encoded Storage link', 'https://storage.googleapis.com/urm-app-images/speaker-images%2Fa.png', 'a.png'],
])('%s in the public folder resolves to its object', (_name, link, file) => {
  expect(publicImageSource(link)).toEqual({ bucket: 'urm-app-images', path: 'speaker-images/' + file });
});

test('variant URLs are tokenless, stay on the rules-checked endpoint and list every width', () => {
  const set = imageVariantSet(image(firebase('speaker-images/My Cover, (1)-wide.jpeg')), own)!;
  const entries = set.srcSet.split(', ');
  expect(entries.map((entry) => entry.split(' ')[1])).toEqual(['160w', '320w', '640w', '1080w']);
  for (const entry of entries) {
    const url = new URL(entry.split(' ')[0]);
    expect(url.origin).toBe('https://firebasestorage.googleapis.com');
    expect(url.search).toBe('?alt=media');
  }
  expect(JSON.stringify(set)).not.toContain('secret-token');
});

test('a new upload stamp always means a new URL', () => {
  const link = firebase('speaker-images/a.png');
  expect(imageVariantSet(image(link, 1), own)!.srcSet).not.toBe(imageVariantSet(image(link, 2), own)!.srcSet);
  expect(imageVariantPath('image-1', 1700000000000, 640)).toBe('image-variants/v1/image-1/1700000000000/640.webp');
});

test('a list cover still linked to Subsplash uses the stored copy of the same image in our bucket', () => {
  const link = 'https://cdn.subsplash.com/images/9XTSHD/_source/x/image.png';
  expect(imageVariantSet(image(link), own)!.src).toBe(
    imageVariantSet(image(firebase('speaker-images/a.png')), own)!.src
  );
  expect(imageVariantSet(image(link), 'someone-elses-bucket')).toBeUndefined();
  for (const other of [
    link.replace('https', 'http'),
    link.replace('cdn.', 'images.'),
    link.replace('.com', '.com.evil.test'),
    link.replace('cdn.', 'user@cdn.'),
    link.replace('.com', '.com:8443'),
    'blob:' + link,
  ])
    expect(isSubsplashImage(other)).toBe(false);
});

test.each([
  firebase('durable-image-sources/uid/request/source'),
  firebase('speaker-request-images/a.png'),
  firebase('image-variants/v1/speaker-images/a.png/1/640.webp'),
  firebase('speaker-images/../durable-image-sources/uid/request/source'),
  firebase('speaker-images/'),
  firebase('speaker-images/a.png').replace('urm-app-images', 'urm-app.appspot.com'),
  firebase('speaker-images/a.png').replace('googleapis.com', 'googleapis.com.evil.test'),
  'https://user@storage.googleapis.com/urm-app-images/speaker-images/a.png',
  'http://storage.googleapis.com/urm-app-images/speaker-images/a.png',
  'https://storage.googleapis.com/urm-app-images/speaker-images/%E0%A4%A',
  '/URM_icon.png',
  '',
  undefined,
])('never derives a variant for %s', (link) => {
  expect(publicImageSource(link)).toBeUndefined();
  expect(imageVariantSet(image(link), own)).toBeUndefined();
});

test.each([null, 0, -1, 1.5, NaN, '1700000000000'])('a missing or invalid stamp %s has no variant', (value) => {
  expect(imageVariantSet(image(firebase('speaker-images/a.png'), value), own)).toBeUndefined();
});

test.each(['', '../x', 'a/b', 'x'.repeat(129)])('an unsafe image ID %s has no variant', (id) => {
  expect(imageVariantSet(image(firebase('speaker-images/a.png'), 1, id), own)).toBeUndefined();
});

test('only whole paths in the public folder qualify', () => {
  expect(isPublicImagePath('speaker-images/a.png')).toBe(true);
  for (const path of [
    'speaker-images',
    'speaker-images/',
    'x/speaker-images/a',
    'speaker-images//a',
    'speaker-images/a\nb',
  ])
    expect(isPublicImagePath(path)).toBe(false);
});
