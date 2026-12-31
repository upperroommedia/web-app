import { randomFillSync } from 'node:crypto';
import sharp from 'sharp';
import { cardPreview } from './cardPreview';
test.each([
  [1440, 1440, 'square', 320, 320],
  [1920, 1080, 'wide', 1080, 608],
  [200, 100, 'banner', 200, 100],
] as const)('derives a bounded WebP without upscaling %i by %i', async (width, height, type, w, h) => {
  const source = await sharp({ create: { width, height, channels: 3, background: 'green' } })
    .jpeg()
    .toBuffer();
  const first = await cardPreview(source, type);
  expect(await sharp(first).metadata()).toMatchObject({ width: w, height: h, format: 'webp' });
  expect(first.equals(await cardPreview(source, type))).toBe(true);
});

test('a picture too detailed for the preview limit gets a narrower preview instead of failing the upload', async () => {
  const raw = randomFillSync(Buffer.alloc(1920 * 1920 * 3));
  const noise = await sharp(raw, { raw: { width: 1920, height: 1920, channels: 3 } }).png().toBuffer();
  const preview = await cardPreview(noise, 'wide');
  expect(preview.length).toBeLessThanOrEqual(512 * 1024);
  expect(await sharp(preview).metadata()).toMatchObject({ width: 768 });
});
