import type { ImgHTMLAttributes, CSSProperties } from 'react';
import loadImage from '../loader';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt'> & {
  src: string;
  alt: string;
  fill?: boolean;
  unoptimized?: boolean;
  priority?: boolean;
  quality?: number;
  objectFit?: CSSProperties['objectFit'];
};

const widths = [32, 48, 64, 96, 128, 192, 256, 384, 640, 828, 1080, 1280, 1920];

export default function Image({
  src,
  alt,
  fill,
  unoptimized,
  priority,
  quality,
  sizes,
  width,
  height,
  style,
  objectFit,
  ...rest
}: Props) {
  const optimize =
    !unoptimized &&
    process.env.NODE_ENV === 'production' &&
    /^https:\/\//.test(src) &&
    ['urm-app', 'urm-app-staging'].includes(process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? '');
  const resize = (pixels: number) => loadImage({ src, width: pixels, quality });
  const pixels = Number(width) || 640;
  const srcSet = optimize
    ? sizes || fill
      ? widths.map((size) => resize(size) + ' ' + size + 'w').join(', ')
      : resize(pixels) + ' 1x, ' + resize(pixels * 2) + ' 2x'
    : undefined;
  return (
    <img
      alt={alt}
      width={width}
      height={height}
      decoding="async"
      loading={priority ? 'eager' : 'lazy'}
      fetchPriority={priority ? 'high' : undefined}
      style={{
        ...(fill ? { position: 'absolute', inset: 0, width: '100%', height: '100%' } : {}),
        objectFit,
        ...style,
      }}
      sizes={srcSet ? sizes ?? (fill ? '100vw' : undefined) : undefined}
      srcSet={srcSet}
      src={optimize ? resize(pixels) : src}
      {...rest}
    />
  );
}
