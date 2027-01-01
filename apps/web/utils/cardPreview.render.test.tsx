import { createHash } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import SermonCover, { loadCardPreview } from '../components/SermonCover';
import type { ImageType } from '../types/Image';

const auth: { currentUser: object | null } = { currentUser: null };
const getDoc = jest.fn();
class Bytes {
  constructor(private text: string) {}
  toBase64() {
    return this.text;
  }
}
jest.mock('../firebase/auth', () => ({
  __esModule: true,
  get default() {
    return auth;
  },
}));
jest.mock('../firebase/firestore', () => ({
  __esModule: true,
  default: {},
  doc: (_db: unknown, ...path: string[]) => path.join('/'),
  getDoc: (...args: unknown[]) => getDoc(...args),
  get Bytes() {
    return Bytes;
  },
}));

const id = 'a'.repeat(64);
const link = (name: string) =>
  'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/durable-image-sources%2Fuid%2F' +
  name +
  '%2Fsource?token=t';
const src = link('one');
const stored = (source: string, text = 'PREVIEW') => ({
  data: () => ({ fingerprint: createHash('sha256').update(source).digest('hex'), webp: new Bytes(text) }),
});
// Server rendering runs no effects, so this is what a returning page paints first.
const firstPaint = (source = src, image = id) =>
  renderToStaticMarkup(
    <SermonCover size={70} src={source} image={{ id: image, downloadLink: source, cardPreview: true } as ImageType} />
  ).replace(/^<img(?!.* src=).*$/, ''); // Waiting: an element that asks for nothing.
const reads = async (count: number) => {
  while (getDoc.mock.calls.length < count) await new Promise(setImmediate);
};
// No staging release covers.
Object.assign(globalThis, { document: { querySelector: () => null } });
let now: jest.SpyInstance;
let time = 1_000_000;

beforeEach(() => {
  time += 10 * 60_000;
  now = jest.spyOn(Date, 'now').mockImplementation(() => time);
  auth.currentUser = { uid: 'first' };
  getDoc.mockReset().mockResolvedValue(stored(src));
});
afterEach(() => now.mockRestore());

test('a preview this sign-in already resolved is in the first render', async () => {
  expect(firstPaint()).toBe('');
  await loadCardPreview(src, id);
  expect(firstPaint()).toContain('data:image/webp;base64,PREVIEW');
});

test('a preview still loading is not guessed at', async () => {
  let finish!: (value: unknown) => void;
  getDoc.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const loading = loadCardPreview(src, id);
  await reads(1);
  expect(firstPaint()).toBe('');
  finish(stored(src));
  await loading;
  expect(firstPaint()).toContain('PREVIEW');
});

test('another source or another image never gets it', async () => {
  await loadCardPreview(src, id);
  expect(firstPaint(link('two'))).toBe('');
  expect(firstPaint(src, 'b'.repeat(64))).toBe('');
});

test('it never survives sign-out, a user change, or signing in again', async () => {
  const first = auth.currentUser;
  await loadCardPreview(src, id);
  auth.currentUser = null;
  expect(firstPaint()).toBe('');
  auth.currentUser = { uid: 'second' };
  expect(firstPaint()).toBe('');
  auth.currentUser = { ...first };
  expect(firstPaint()).toBe('');
});

test('a read that finishes after a user change stays with the user who made it', async () => {
  let finish!: (value: unknown) => void;
  getDoc.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const loading = loadCardPreview(src, id);
  await reads(1);
  const reader = auth.currentUser;
  auth.currentUser = { uid: 'second' };
  finish(stored(src));
  // A mounted card compares this with the current user before showing it.
  expect((await loading).user).toBe(reader);
  expect(firstPaint()).toBe('');
});

const denied = () => Object.assign(new Error('denied'), { code: 'permission-denied' });

test('a later visit shows the known preview while it is checked again, and drops it if access is refused', async () => {
  await loadCardPreview(src, id);
  time += 61_000;
  let refuse!: (error: Error) => void;
  getDoc.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
  const recheck = loadCardPreview(src, id);
  await reads(2);
  expect(firstPaint()).toContain('PREVIEW');
  refuse(denied());
  expect((await recheck).url).toBeUndefined();
  expect(firstPaint()).toBe('');
});

// The original's link carries a token, so handing it to an <img> is enough to fetch it.
test('nobody signed in means no request for the private original', async () => {
  auth.currentUser = null;
  expect(await loadCardPreview(src, id)).toEqual({ url: undefined, user: null });
  expect(getDoc).not.toHaveBeenCalled();
});

test.each(['permission-denied', 'unauthenticated'])(
  'a read refused with %s never falls back to the original',
  async (code) => {
    getDoc.mockRejectedValue(Object.assign(new Error(code), { code }));
    expect((await loadCardPreview(src, id)).url).toBeUndefined();
  }
);

test.each([
  ['the preview is missing', () => getDoc.mockResolvedValue({ data: () => undefined })],
  ['the network fails', () => getDoc.mockRejectedValue(Object.assign(new Error('offline'), { code: 'unavailable' }))],
])('a signed-in viewer still gets the original when %s', async (_name, fail) => {
  fail();
  expect((await loadCardPreview(src, id)).url).toBe(src);
});

test.each([null, { uid: 'second' }])(
  'signing out or switching user while a read fails gives no original (%j)',
  async (next) => {
    let fail!: (error: Error) => void;
    getDoc.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const loading = loadCardPreview(src, id);
    await reads(1);
    auth.currentUser = next;
    fail(Object.assign(new Error('offline'), { code: 'unavailable' }));
    expect((await loading).url).toBeUndefined();
  }
);

test('signing out while a read finds no preview gives no original', async () => {
  let finish!: (value: unknown) => void;
  getDoc.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const loading = loadCardPreview(src, id);
  await reads(1);
  auth.currentUser = null;
  finish({ data: () => undefined });
  expect((await loading).url).toBeUndefined();
});
