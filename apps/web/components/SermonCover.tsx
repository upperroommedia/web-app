import { useEffect, useState } from 'react';

async function preview(src: string): Promise<string> {
  const data = document.querySelector<HTMLMetaElement>('meta[name="urm-covers"]')?.content;
  if (!data || !/^https:\/\/(?:firebase)?storage\.googleapis\.com\//.test(src)) return src;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src));
  const key = Array.from(new Uint8Array(hash, 0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const name = new URLSearchParams(data).get(key);
  return name && /^[a-f0-9]{32}$/.test(name) ? '/assets/cover-' + name + '.webp' : src;
}

// Resolve the immutable release asset before mounting an img. Setting a
// remote src first can race the digest and wake the resize service.
export function useCardCover(src?: string, previewUrl?: string) {
  const [image, setImage] = useState<{ original: string; url: string }>();
  useEffect(() => {
    if (!src || previewUrl) return;
    let live = true;
    void preview(src)
      .catch(() => src)
      .then((url) => {
        if (live) setImage({ original: src, url });
      });
    return () => {
      live = false;
    };
  }, [src, previewUrl]);
  return previewUrl || (image && image.original === src ? image.url : undefined);
}

export default function SermonCover({ src, previewUrl }: { src: string; previewUrl?: string }) {
  const url = useCardCover(src, previewUrl);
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
