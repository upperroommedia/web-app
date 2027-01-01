import { renderToStaticMarkup } from 'react-dom/server';
import Image from '../components/Image';
import SeriesCover from '../components/SeriesCover';
import AvatarWithDefaultImage from '../components/AvatarWithDefaultImage';
import SermonCover, { cardPreviewId } from '../components/SermonCover';
import { imageVariantSet } from '../../../packages/shared/shared/imageVariants';
import { forgetMissingVariants, isVariantMissing, rememberMissingVariant } from './missingVariants';
import type { ImageType } from '../types/Image';
import type { Series } from '../types/Series';

const environment = process.env as Record<string, string | undefined>;
const saved = { mode: environment.NODE_ENV, project: environment.NEXT_PUBLIC_FIREBASE_PROJECT_ID };
const firebase = (path: string) =>
  'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/' +
  encodeURIComponent(path) +
  '?alt=media&token=SECRET';
const image = (downloadLink: string, id = 'image-1'): ImageType => ({
  id,
  downloadLink,
  dateAddedMillis: 1700000000000,
  size: 'original',
  type: 'wide',
  width: 1920,
  height: 1080,
  name: 'cover',
});
const publicImage = image(firebase('speaker-images/cover-wide.jpeg'));
const privateImage = image(firebase('durable-image-sources/uid/request/source'), 'a'.repeat(64));
const html = (element: React.ReactElement) => renderToStaticMarkup(element).replace(/&amp;/g, '&');

beforeEach(() => {
  environment.NODE_ENV = 'production';
  environment.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'urm-app';
  forgetMissingVariants();
});
afterAll(() => {
  environment.NODE_ENV = saved.mode;
  environment.NEXT_PUBLIC_FIREBASE_PROJECT_ID = saved.project;
});

// Server rendering runs no effects, so this is what the first paint requests.
test.each([
  [
    'a series cover',
    <SeriesCover key="s" series={{ id: 's', images: [publicImage] } as unknown as Series} sizes="358px" />,
    '358px',
  ],
  ['an avatar', <AvatarWithDefaultImage key="a" image={publicImage} altName="x" width={40} height={40} />, '40px'],
  ['a sermon thumbnail', <SermonCover key="t" src={publicImage.downloadLink} image={publicImage} size={70} />, '70px'],
  [
    'a table thumbnail',
    <Image key="i" src={publicImage.downloadLink} image={publicImage} width={44} height={44} alt="" />,
    '44px',
  ],
])('%s asks only for stored variants on its first render', (_name, element, sizes) => {
  const markup = html(element);
  expect(markup).toContain(`srcSet="${imageVariantSet(publicImage, 'urm-app-images')!.srcSet}"`);
  expect(markup).toContain(`sizes="${sizes}"`);
  expect(markup).not.toMatch(/SECRET|cloudfunctions|_fah/);
});

test('a list cover linked to Subsplash uses our stored copy', () => {
  const markup = html(
    <Image src="https://cdn.subsplash.com/a.png" image={image('https://cdn.subsplash.com/a.png')} alt="" />
  );
  expect(markup).toContain('image-variants%2Fv1%2Fimage-1%2F1700000000000%2F640.webp');
});

test('a private upload never asks for a variant, and waits for its signed-in preview', () => {
  expect(html(<Image src={privateImage.downloadLink} image={privateImage} sizes="70px" alt="Cover" />)).toBe(
    '<img alt="" decoding="async" loading="lazy"/>'
  );
});

test('a variant known to be missing is not requested again: the original is used at once, never a function', () => {
  rememberMissingVariant(imageVariantSet(publicImage, 'urm-app-images')!.key);
  const markup = html(<SeriesCover series={{ id: 's', images: [publicImage] } as unknown as Series} sizes="358px" />);
  expect(markup).toContain(`src="${publicImage.downloadLink}"`);
  expect(markup).not.toMatch(/image-variants|srcSet|cloudfunctions/);
});

test('plain images and local development use the file as it is', () => {
  expect(html(<Image src="/URM_icon.png" alt="" width={32} />)).toContain('src="/URM_icon.png"');
  environment.NODE_ENV = 'development';
  expect(html(<Image src={publicImage.downloadLink} image={publicImage} alt="" />)).not.toContain('image-variants');
});

test('a private upload uses its preview even when a search record dropped the flag', () => {
  expect(cardPreviewId(privateImage)).toBe(privateImage.id);
  expect(cardPreviewId({ ...publicImage, id: 'b'.repeat(64), cardPreview: true })).toBe('b'.repeat(64));
  expect(cardPreviewId(publicImage)).toBeUndefined();
  expect(cardPreviewId({ ...privateImage, id: 'legacy-uuid' })).toBeUndefined();
  expect(cardPreviewId(undefined)).toBeUndefined();
});

test('misses survive a reload, expire within minutes so one network failure is not kept, and tolerate blocked storage', () => {
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  Object.defineProperty(globalThis, 'sessionStorage', { value: sessionStorage, configurable: true });
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  rememberMissingVariant('a');
  jest.isolateModules(() => {
    const reloaded = jest.requireActual('./missingVariants') as typeof import('./missingVariants');
    expect(reloaded.isVariantMissing('a')).toBe(true);
    now.mockReturnValue(1_000_000 + 2 * 60 * 1000 + 1);
    expect(reloaded.isVariantMissing('a')).toBe(false);
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    get: () => {
      throw new Error('blocked');
    },
    configurable: true,
  });
  rememberMissingVariant('b');
  expect(isVariantMissing('b')).toBe(true);
  now.mockRestore();
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
});
