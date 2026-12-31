import { useState, type ImgHTMLAttributes, type CSSProperties } from 'react';
import { imageVariantSet } from '../../../packages/shared/shared/imageVariants';
import { getFirebaseImagesBucket } from '../shared/firebaseProjectConfig';
import type { ImageType } from '../types/Image';
import { isVariantMissing, rememberMissingVariant } from '../utils/missingVariants';
import { cardPreviewId, useCardCover } from './SermonCover';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt'> & {
  src: string;
  alt: string;
  /** The artwork record behind src. It lets the browser load a stored, smaller copy. */
  image?: Pick<ImageType, 'id' | 'downloadLink' | 'dateAddedMillis' | 'cardPreview'>;
  fill?: boolean;
  priority?: boolean;
  objectFit?: CSSProperties['objectFit'];
};

export default function Image({
  src,
  alt,
  image,
  fill,
  priority,
  sizes,
  width,
  height,
  style,
  objectFit,
  onError,
  ...rest
}: Props) {
  // A caller that already chose another copy, such as a preview, gets exactly that.
  const record = image?.downloadLink === src ? image : undefined;
  const cover = useCardCover(record && src, cardPreviewId(record));
  const [failed, setFailed] = useState<string>();
  const variants =
    record && cover === src && process.env.NODE_ENV === 'production'
      ? imageVariantSet(record, getFirebaseImagesBucket())
      : undefined;
  const variant = variants && failed !== variants.key && !isVariantMissing(variants.key) ? variants : undefined;
  const copy = cover && failed !== cover ? cover : src;
  // Safari requests a new file after each attribute change. Point srcset straight
  // at the original, because removing it would ask for the missing copy again.
  const srcSet = variant?.srcSet ?? (variants && failed === variants.key ? copy : undefined);
  if (record && !cover) return null;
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
      {...rest}
      sizes={srcSet && (sizes ?? (width ? parseInt(String(width), 10) + 'px' : '100vw'))}
      srcSet={srcSet}
      src={variant?.src ?? copy}
      onError={(event) => {
        // The same element moves on to the original, so nothing flashes or remounts.
        if (variant) {
          rememberMissingVariant(variant.key);
          setFailed(variant.key);
        } else if (copy !== src) setFailed(copy);
        else onError?.(event);
      }}
    />
  );
}
