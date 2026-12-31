import sharp from 'sharp';

// Generated from the exact local bytes sent to the provider. Keep this
// derivative off the public CDN and out of embedded search/list documents.
export async function cardPreview(source: string | Buffer, type: string) {
  // A full-width phone card is about 358 CSS pixels at 3x density.
  const width = type === 'square' ? 320 : 1080;
  const preview = await sharp(source, { limitInputPixels: 40_000_000, failOn: 'warning' })
    .rotate()
    .resize(width, width, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 76 })
    .toBuffer();
  if (preview.length > 512 * 1024) throw new Error('Image preview exceeds limit');
  return preview;
}
