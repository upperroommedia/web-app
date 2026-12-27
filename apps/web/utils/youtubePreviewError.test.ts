import { youtubePreviewError } from './youtubePreviewError';

it('explains a missing embedding site identity without blaming the pasted link', () => {
  const message = youtubePreviewError(153);
  expect(message).toMatch(/verify the uploader site.*153/);
  expect(message).not.toMatch(/link|video ID/i);
});

it.each([
  [100, 'private or deleted'],
  [101, 'owner'],
  [150, 'owner'],
  [2, 'error 2'],
  [5, 'error 5'],
] as const)('explains YouTube preview error %i', (code, text) => {
  expect(youtubePreviewError(code)).toContain(text);
});

it('keeps unclassified player and script failures separate from URL validation', () => {
  expect(youtubePreviewError()).toMatch(/preview/);
  expect(youtubePreviewError(999)).toBe(youtubePreviewError());
});
