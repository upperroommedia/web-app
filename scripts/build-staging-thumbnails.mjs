import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// Use the workspace's pinned image codec. Fetch only anonymous, explicitly
// public objects. Never forward credentials, signed URLs or download tokens.
const sharp = createRequire(new URL('../functions/package.json', import.meta.url))('sharp');
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const maxBytes = 8 * 1024 * 1024;
export const publicCover = (src) => {
  if (typeof src !== 'string' || src.length > 1024 || /[?#\\\s]/.test(src)) return false;
  try {
    const u = new URL(src);
    return (
      u.href === src &&
      u.origin === 'https://storage.googleapis.com' &&
      !u.username &&
      !u.password &&
      /^\/urm-app(?:-staging)?-images\/speaker-images(?:%2F|\/)/i.test(u.pathname)
    );
  } catch {
    return false;
  }
};

export async function thumbnail(src, get = fetch) {
  if (!publicCover(src)) return;
  const options = { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000) };
  const head = await get(src, { ...options, method: 'HEAD' });
  const length = Number(head.headers.get('content-length'));
  const etag = head.headers.get('etag');
  const isPublic = (response) => {
    const policy = response.headers.get('cache-control') ?? '';
    return (
      response.status === 200 &&
      /\bpublic\b/i.test(policy) &&
      !/private|no-store|no-cache/i.test(policy) &&
      /^image\/(jpeg|webp|png)$/i.test(response.headers.get('content-type') ?? '')
    );
  };
  if (!isPublic(head) || !etag || !Number.isSafeInteger(length) || length < 1 || length > maxBytes) return;
  const response = await get(src, { ...options, headers: { 'if-match': etag, 'accept-encoding': 'identity' } });
  if (
    !isPublic(response) ||
    response.headers.get('etag') !== etag ||
    Number(response.headers.get('content-length')) !== length ||
    response.headers.has('content-encoding')
  ) {
    await response.body?.cancel();
    return;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== length) return;
  return sharp(bytes, { limitInputPixels: 32_000_000, failOn: 'error' })
    .rotate()
    .resize(320, 320, { fit: 'cover', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}
async function generate() {
  const root = resolve('apps/web/dist');
  const shell = await readFile(resolve(root, 'index.html'), 'utf8');
  if (!shell.includes('</head>') || shell.includes('name="urm-covers"')) throw Error('Build a fresh shell first');
  const app = initializeApp({ projectId: 'urm-app-staging', credential: applicationDefault() });
  try {
    const docs = await getFirestore(app)
      .collection('sermons')
      .orderBy('createdAtMillis', 'desc')
      .limit(60)
      .select('images')
      .get();
    const candidates = [
      ...new Set(
        docs.docs.map((d) => d.data().images?.find?.((x) => x?.type === 'square')?.downloadLink).filter(publicCover)
      ),
    ];
    const work = [...candidates],
      manifest = new Map();
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (work.length) {
          const src = work.shift();
          const cover = await thumbnail(src).catch(() => undefined);
          if (!cover) continue;
          const name = digest(cover);
          await writeFile(resolve(root, 'assets', 'cover-' + name + '.webp'), cover);
          manifest.set(digest(src), name);
        }
      })
    );
    // Only opaque digests go into the HTML. The fallback stays the original
    // authorized URL for new, private, missing or unsupported artwork.
    const entries = [...manifest]
      .sort()
      .map(([k, v]) => k + '=' + v)
      .join('&');
    await writeFile(
      resolve(root, 'index.html'),
      shell.replace('</head>', '<meta name="urm-covers" content="' + entries + '"></head>')
    );
    console.log('Prepared', manifest.size, 'staging thumbnails from', candidates.length, 'public covers');
  } finally {
    await deleteApp(app);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await generate();
