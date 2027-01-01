import { useEffect, useState, type RefObject } from 'react';
import type { ImageType } from '../types/Image';
import Image from './Image';

// Only share in-flight and recent reads within one Firebase sign-in. Firebase
// makes a new user object for each sign-in, so nothing here outlives it.
type Entry = { expires: number; url: Promise<string>; resolved?: string };
const recent = new WeakMap<object, Map<string, Entry>>();
const LIMIT = 48; // Two list pages.
const entryKey = (src: string, id: string) => JSON.stringify([id, src]);
let session: { readonly currentUser: object | null } | undefined;

const refused = (error: unknown) =>
  ['permission-denied', 'unauthenticated'].includes(String((error as { code?: unknown })?.code));

/**
 * What a private cover may show, and the sign-in that read it. The original's
 * link carries a token, so an <img> would fetch it for anyone. Offer it only when
 * the preview is missing or unreachable and that same user is still signed in.
 */
export async function loadCardPreview(src: string, id: string): Promise<{ url?: string; user: object | null }> {
  session ??= (await import('../firebase/auth')).default;
  const auth = session;
  const user = auth.currentUser;
  if (!user) return { url: undefined, user };
  const entries = recent.get(user) ?? new Map<string, Entry>();
  recent.set(user, entries);
  const key = entryKey(src, id);
  let entry = entries.get(key);
  if (!entry || entry.expires <= Date.now()) {
    if (!entry && entries.size >= LIMIT) entries.delete(entries.keys().next().value!);
    // Keep showing the known preview while it is read again.
    entry = { url: preview(src, id), expires: Date.now() + 60000, resolved: entry?.resolved };
    entries.delete(key);
    entries.set(key, entry);
  }
  let url: string | undefined;
  try {
    url = entry.resolved = await entry.url;
  } catch (error) {
    if (entries.get(key) === entry) entries.delete(key);
    url = refused(error) ? undefined : src;
  }
  return { url: auth.currentUser === user ? url : undefined, user };
}

async function preview(src: string, id?: string): Promise<string> {
  if (id && /^[a-f0-9]{64}$/.test(id)) {
    const { default: db, doc, getDoc, Bytes } = await import('../firebase/firestore');
    const key = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src));
    const expected = Array.from(new Uint8Array(key), (b) => b.toString(16).padStart(2, '0')).join('');
    const value = (await getDoc(doc(db, 'images', id, 'previews', 'card'))).data();
    if (value?.fingerprint === expected && value.webp instanceof Bytes)
      return 'data:image/webp;base64,' + value.webp.toBase64();
  }
  const data = document.querySelector<HTMLMetaElement>('meta[name="urm-covers"]')?.content;
  if (!data || !/^https:\/\/(?:firebase)?storage\.googleapis\.com\//.test(src)) return src;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src));
  const key = Array.from(new Uint8Array(hash, 0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const name = new URLSearchParams(data).get(key);
  return name && /^[a-f0-9]{32}$/.test(name) ? '/assets/cover-' + name + '.webp' : src;
}

// Only staging releases carry the generated cover list.
let releaseCovers: boolean | undefined;
const hasReleaseCovers = () =>
  (releaseCovers ??= typeof document !== 'undefined' && Boolean(document.querySelector('meta[name="urm-covers"]')));

/**
 * The element a cover scrolls in, because margins on the window do not reach inside
 * it, and the element to watch. Safari never reports anything inside a row whose
 * `content-visibility` lets it skip drawing, so watch that row instead.
 */
function surroundings(cover: Element) {
  let root: Element | null = null;
  let watched = cover;
  for (let parent = cover.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.contentVisibility === 'auto') watched = parent;
    if (/auto|scroll/.test(style.overflowY)) root = parent;
  }
  return { root, watched };
}
const inView = new Set<Promise<void>>();
/**
 * Reads a preview once its cover is within a screen of view. Firestore answers
 * reads made together in one piece, so covers below the screen ask only after
 * those in view have arrived. Otherwise they would hold them up.
 */
function readWhenNear(element: Element | null, read: () => Promise<void>): () => void {
  if (!element || typeof IntersectionObserver === 'undefined') {
    void read();
    return () => undefined;
  }
  let live = true;
  const { root, watched } = surroundings(element);
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries.find(({ isIntersecting }) => isIntersecting);
      if (!entry) return;
      observer.disconnect();
      const { top = 0, bottom = window.innerHeight } = root?.getBoundingClientRect() ?? {};
      if (entry.boundingClientRect.bottom > top && entry.boundingClientRect.top < bottom) {
        const reading = read().finally(() => inView.delete(reading));
        inView.add(reading);
        return;
      }
      // Every cover in view registers in this frame, before the timer looks.
      setTimeout(async () => {
        await Promise.allSettled(inView);
        if (live) await read();
      });
    },
    { root, rootMargin: '100% 0px' }
  );
  observer.observe(watched);
  return () => {
    live = false;
    observer.disconnect();
  };
}

// A stored preview or release asset needs a lookup, so wait for it: setting a
// remote src first can race the digest and wake the resize service. Any other
// cover is already known, so return it for the first render instead of a frame later.
export function useCardCover(
  src: string | undefined,
  previewId: string | undefined,
  element: RefObject<Element | null>
) {
  const [image, setImage] = useState<{ original: string; previewId?: string; user?: object | null; url?: string }>();
  const lookup = Boolean(src && (previewId || hasReleaseCovers()));
  const user = previewId ? session?.currentUser : undefined;
  useEffect(() => {
    if (!src || !lookup) return;
    let live = true;
    const show = (loaded: { user?: object | null; url?: string }) => {
      if (live) setImage({ original: src, previewId, ...loaded });
    };
    const stop = previewId
      ? readWhenNear(element.current, () => loadCardPreview(src, previewId).then(show, () => undefined))
      : void preview(src).then(
          (url) => show({ url }),
          () => show({ url: src })
        );
    return () => {
      live = false;
      stop?.();
    };
  }, [src, previewId, lookup, user, element]);
  if (!lookup) return src || undefined;
  if (image && image.original === src && image.previewId === previewId && image.user === user) return image.url;
  // Going back to a list: this sign-in has already read the preview.
  return user && previewId && src ? recent.get(user)?.get(entryKey(src, previewId))?.resolved : undefined;
}

/** Every upload since the durable image flow has a stored preview, whatever a search record kept. */
export const cardPreviewId = (image?: Pick<ImageType, 'id' | 'downloadLink' | 'cardPreview'>): string | undefined =>
  image &&
  /^[a-f0-9]{64}$/.test(image.id) &&
  (image.cardPreview || /durable-image-sources(?:%2F|\/)/i.test(image.downloadLink))
    ? image.id
    : undefined;

export default function SermonCover({ src, image, size }: { src: string; image?: ImageType; size: number }) {
  return (
    <Image
      alt=""
      src={src}
      image={image}
      sizes={size + 'px'}
      style={{ display: 'block', objectFit: 'cover', width: '100%', height: '100%' }}
    />
  );
}
