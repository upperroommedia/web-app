import { useEffect, useState } from 'react';

async function preview(src: string): Promise<string> {
  const data = document.querySelector<HTMLMetaElement>('meta[name="urm-covers"]')?.content;
  if (!data || !src.startsWith('https://storage.googleapis.com/') || src.includes('?')) return src;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src));
  const key = Array.from(new Uint8Array(hash, 0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const name = new URLSearchParams(data).get(key);
  return name && /^[a-f0-9]{32}$/.test(name) ? '/assets/cover-' + name + '.webp' : src;
}

export default function SermonCover({ src }: { src: string }) {
  const [image, setImage] = useState<{ original: string; url: string }>();
  useEffect(() => {
    let live = true;
    void preview(src)
      .catch(() => src)
      .then((url) => {
        if (live) setImage({ original: src, url });
      });
    return () => {
      live = false;
    };
  }, [src]);
  if (image?.original !== src) return null;
  return (
    <img
      alt=""
      loading="lazy"
      decoding="async"
      src={image.url}
      style={{ display: 'block', objectFit: 'cover', width: '100%', height: '100%' }}
      onError={() => {
        if (image.url !== src) setImage({ original: src, url: src });
      }}
    />
  );
}
