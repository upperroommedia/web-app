import sharp from 'sharp';

// Generated from the exact local bytes sent to the provider. Keep this
// derivative off the public CDN and out of embedded search/list documents.
export async function cardPreview(source: string | Buffer, type: string) {
  // A full-width phone card is about 358 CSS pixels at 3x density, and a square is also
  // shown at up to 160 on its own page. Fall back to a narrower preview rather than
  // fail the upload over an unusually detailed picture.
  for (const width of type === 'square' ? [640] : [1080, 768]) {
    const preview = await sharp(source, { limitInputPixels: 40_000_000, failOn: 'warning' })
      .rotate()
      .resize(width, width, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 76 })
      .toBuffer();
    if (preview.length <= 512 * 1024) return preview;
  }
  throw new Error('Image preview exceeds limit');
}
