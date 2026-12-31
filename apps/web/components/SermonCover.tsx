import { useEffect, useState } from 'react';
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

// A stored preview or release asset needs a lookup, so wait for it: setting a
// remote src first can race the digest and wake the resize service. Any other
// cover is already known, so return it for the first render instead of a frame later.
export function useCardCover(src?: string, previewId?: string) {
  const [image, setImage] = useState<{ original: string; previewId?: string; user?: object | null; url?: string }>();
  const lookup = Boolean(src && (previewId || hasReleaseCovers()));
  const user = previewId ? session?.currentUser : undefined;
  useEffect(() => {
    if (!src || !lookup) return;
    let live = true;
    const load = previewId
      ? loadCardPreview(src, previewId).catch(() => undefined)
      : preview(src).then(
          (url) => ({ url }),
          () => ({ url: src })
        );
    void load.then((loaded) => {
      if (live && loaded) setImage({ original: src, previewId, ...loaded });
    });
    return () => {
      live = false;
    };
  }, [src, previewId, lookup, user]);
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
