import { useEffect, useState } from 'react';

// Only share in-flight and recent reads within one Firebase sign-in.
const recent = new WeakMap<object, Map<string, { expires: number; url: Promise<string> }>>();
async function cachedPreview(src: string, id?: string) {
  if (!id) return preview(src);
  const { default: auth } = await import('../firebase/auth');
  const user = auth.currentUser;
  if (!user) return src;
  const entries = recent.get(user) ?? new Map<string, { expires: number; url: Promise<string> }>();
  recent.set(user, entries);
  const key = JSON.stringify([id, src]);
  const old = entries.get(key);
  if (old && old.expires > Date.now()) return old.url;
  if (entries.size >= 24) entries.delete(entries.keys().next().value!);
  const url = preview(src, id);
  entries.set(key, { url, expires: Date.now() + 60000 });
  try {
    return await url;
  } catch (error) {
    if (entries.get(key)?.url === url) entries.delete(key);
    throw error;
  }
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
  const [image, setImage] = useState<{ original: string; url: string }>();
  const lookup = Boolean(src && (previewId || hasReleaseCovers()));
  useEffect(() => {
    if (!src || !lookup) return;
    let live = true;
    void cachedPreview(src, previewId)
      .catch(() => src)
      .then((url) => {
        if (live) setImage({ original: src, url });
      });
    return () => {
      live = false;
    };
  }, [src, previewId, lookup]);
  if (!lookup) return src || undefined;
  return image && image.original === src ? image.url : undefined;
}

export default function SermonCover({ src, previewId }: { src: string; previewId?: string }) {
  const url = useCardCover(src, previewId);
  const [failed, setFailed] = useState<string>();
  if (!url) return null;
  return (
    <img
      alt=""
      loading="lazy"
      decoding="async"
      src={failed === url ? src : url}
      style={{ display: 'block', objectFit: 'cover', width: '100%', height: '100%' }}
      onError={() => setFailed(url)}
    />
  );
}
