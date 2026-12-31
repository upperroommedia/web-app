import { useCardCover } from './SermonCover';
import { useState } from 'react';
import Box from '@mui/material/Box';
import type { Series } from '../types/Series';
import Image from './Image';

const coverTypes = ['wide', 'banner', 'square'] as const;
const palettes = [
  ['#25334e', '#5869a4'],
  ['#164643', '#308779'],
  ['#482843', '#aa5864'],
  ['#693729', '#b97743'],
] as const;

function EmptyCover({ id }: { id: string }) {
  const [from, to] = palettes[(id.charCodeAt(0) || 0) % palettes.length];
  return (
    <Box
      data-testid="series-placeholder"
      sx={{
        position: 'absolute',
        inset: 0,
        background: 'linear-gradient(120deg, ' + from + ', ' + to + ')',
        color: 'rgba(255,255,255,0.85)',
      }}
    >
      <svg width="100%" height="100%" viewBox="0 0 320 180" fill="none" stroke="currentColor">
        <g opacity=".14">
          {[48, 62, 76, 90, 104, 118, 132].map((r) => (
            <g key={r}>
              <circle cx="3" cy="167" r={r} />
              <circle cx="317" cy="13" r={r} />
            </g>
          ))}
        </g>
        <g strokeWidth="4" strokeLinecap="round">
          {[5, 12, 20, 9, 25, 15, 7, 11, 4].map((h, i) => (
            <path key={i} d={'M' + (128 + i * 8) + ' ' + (90 - h) + 'v' + 2 * h} />
          ))}
        </g>
      </svg>
    </Box>
  );
}

export default function SeriesCover({ series, sizes }: { series: Series; sizes: string }) {
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const image = coverTypes
    .map((type) =>
      series.images?.find((item) => item.type === type && item.downloadLink && !unavailable.includes(item.downloadLink))
    )
    .find(Boolean);
  const cover = useCardCover(image?.downloadLink, image?.cardPreview ? image.id : undefined);
  const [broken, setBroken] = useState<string>();
  return (
    <Box
      aria-hidden="true"
      sx={{
        position: 'relative',
        width: '100%',
        aspectRatio: '16 / 9',
        overflow: 'hidden',
        bgcolor: image?.averageColorHex || 'action.hover',
      }}
    >
      {image && cover ? (
        <Image
          key={image.downloadLink}
          src={broken === cover ? image.downloadLink : cover}
          unoptimized={cover !== image.downloadLink && broken !== cover}
          alt=""
          fill
          sizes={sizes}
          objectFit={image.type === 'wide' ? 'cover' : 'contain'}
          onError={() =>
            cover !== image.downloadLink && broken !== cover
              ? setBroken(cover)
              : setUnavailable((previous) => [...previous, image.downloadLink])
          }
        />
      ) : image ? null : (
        <EmptyCover id={series.id} />
      )}
    </Box>
  );
}
