import { renderToStaticMarkup } from 'react-dom/server';
import SermonCover from '../components/SermonCover';
import type { ImageType } from '../types/Image';

const publicLink =
  'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/speaker-images%2Fcover-wide.jpeg?alt=media&token=t';
const privateLink =
  'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/durable-image-sources%2Fuid%2Freq%2Fsource?alt=media&token=t';
const id = 'a'.repeat(64);

// Server rendering runs no effects, so this is exactly what the first paint contains.
test('a cover that needs no lookup is in the first render', () => {
  expect(renderToStaticMarkup(<SermonCover size={70} src={publicLink} />)).toContain('<img');
  expect(renderToStaticMarkup(<SermonCover size={70} src="/URM_icon.png" />)).toContain('src="/URM_icon.png"');
});
test('a cover with a stored private preview still waits, so the full original never starts loading', () => {
  expect(
    renderToStaticMarkup(
      <SermonCover size={70} src={privateLink} image={{ id, downloadLink: privateLink } as ImageType} />
    )
  ).not.toContain('src=');
});
