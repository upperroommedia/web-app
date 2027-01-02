import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSubsplashShortCode, subsplashShortLink } from '@upperroom/shared/shared/subsplashShortLink';
import { createEmptySermon } from '../types/Sermon';
import { uploadStatus, type Sermon } from '../types/SermonTypes';

const environment = jest.fn();
jest.mock('../context/provider/ProviderEnvironmentContext', () => ({
  useProviderEnvironment: () => environment(),
}));
const link = jest.fn();
jest.mock('../hooks/useSermonLink', () => ({ __esModule: true, default: () => link() }));
import ViewInApp, { viewInAppAddress } from '../components/ViewInApp';

const href = 'https://subspla.sh/t3cm6f5';
const live = { status: { mode: 'live', ready: true }, loading: false, error: false };
const published = (overrides: Partial<Sermon> = {}): Sermon => {
  const sermon = createEmptySermon();
  return {
    ...sermon,
    title: 'The Fig Tree',
    subsplashId: 'media',
    numberOfLists: 4,
    numberOfListsUploadedTo: 4,
    status: { ...sermon.status, subsplash: uploadStatus.UPLOADED },
    ...overrides,
  };
};
const render = (sermon: Sermon, props: Partial<React.ComponentProps<typeof ViewInApp>> = {}) =>
  renderToStaticMarkup(<ViewInApp sermon={sermon} {...props} />);
/** Every tag with its text and attributes, apart from the link itself and Emotion's styles and class names. */
const elements = (html: string) =>
  [...html.matchAll(/<(\/?\w+)([^>]*)>([^<]*)/g)]
    .map(([, tag, attributes, text]) => ({
      tag,
      text,
      attributes: [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)]
        .map(([, name, value]) => [name, value])
        .filter(([name]) => !['class', 'href', 'role'].includes(name)),
    }))
    .filter(({ tag }) => !tag.endsWith('style'));
const notUploaded = { ...createEmptySermon().status, subsplash: uploadStatus.NOT_UPLOADED };

beforeEach(() => {
  environment.mockReturnValue(live);
  link.mockReturnValue({ href, loading: false });
});

describe('Subsplash short links', () => {
  it('accepts only plain codes', () => {
    expect(subsplashShortLink('t3cm6f5')).toBe('https://subspla.sh/t3cm6f5');
    for (const value of [undefined, null, '', 7, 'a b', '../x', 'a/b', 'x?y=1', '//evil', 'abc', 'a'.repeat(17), {}])
      expect([parseSubsplashShortCode(value), subsplashShortLink(value)]).toEqual([undefined, undefined]);
  });
});

describe('View in app', () => {
  it('is a real link that opens separately and names the sermon', () => {
    const html = render(published());
    const link = html.match(/<a\b[^>]*>/)![0];
    expect(link).toContain('href="https://subspla.sh/t3cm6f5"');
    expect(link).toContain('target="_blank"');
    expect(link).toMatch(/rel="[^"]*noopener/);
    expect(link).toContain('aria-label="View in app: The Fig Tree"');
    expect(html).toContain('View in app');
  });

  // The iPhone address was checked by hand: it opens this sermon in the app.
  const inApp = 'sap/eyJoYW5kbGVyIjoibmF0aXZlU2hlbGwiLCJtb2R1bGVDb21tYW5kIjp7InJvdXRlIjoiL21lZGlhL2QvdDNjbTZmNSJ9fQ==';
  it.each([
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', `sap9xtshd://${inApp}`],
    [
      'Android',
      'Mozilla/5.0 (Linux; Android 16; Pixel 9)',
      `intent://${inApp}#Intent;scheme=sap9xtshd;S.browser_fallback_url=https%3A%2F%2Fsubspla.sh%2Ft3cm6f5;end`,
    ],
  ])('opens the app itself on %s, without leaving an empty tab', (_name, userAgent, address) => {
    const agent = jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    try {
      const link = render(published()).match(/<a\b[^>]*>/)![0];
      expect(link).toContain(`href="${address}"`);
      expect(link).not.toContain('target');
    } finally {
      agent.mockRestore();
    }
    expect(viewInAppAddress(href, 'Mozilla/5.0 (Macintosh)')).toBe(href);
  });

  it('is hidden while the sermon has no matching link', () => {
    link.mockReturnValue({ href: undefined, loading: false });
    expect(render(published())).toBe('');
  });

  it('is hidden when the item was created but never confirmed, and returns when it is published again', () => {
    const unpublished = published({ status: notUploaded, numberOfListsUploadedTo: 0 });
    expect(render(unpublished)).toBe('');
    expect(render({ ...unpublished, numberOfListsUploadedTo: 1 })).toContain(href);
  });

  it.each([
    ['simulated publishing', { ...live, status: { mode: 'sandbox', ready: true } }],
    ['an unready mode', { ...live, status: { mode: 'live', ready: false } }],
    ['an unknown mode', { loading: false, error: true }],
    ['a live mode that could not be checked again', { ...live, error: true }],
  ])('is hidden in %s', (_name, value) => {
    environment.mockReturnValue(value);
    expect(render(published())).toBe('');
  });

  it('holds its space without offering a link while anything is still loading', () => {
    const ready = render(published());
    for (const [mode, read] of [
      [
        { loading: true, error: false },
        { href, loading: false },
      ],
      [live, { href: undefined, loading: true }],
    ]) {
      environment.mockReturnValue(mode);
      link.mockReturnValue(read);
      const waiting = render(published());
      expect(waiting).not.toContain('href');
      expect(waiting).toContain('visibility:hidden');
      expect(elements(waiting)).toEqual(elements(ready));
    }
    expect(ready).not.toContain('visibility:hidden');
    expect(elements(ready).map(({ text }) => text)).toEqual(expect.arrayContaining(['View in app', 'In 4 of 4 lists']));
  });

  it('stays available for a partly published sermon or one only in a series', () => {
    expect(render(published({ status: notUploaded, numberOfListsUploadedTo: 3 }))).toContain('href');
    expect(
      render(published({ status: notUploaded, numberOfLists: 0, numberOfListsUploadedTo: 0 }), {
        seriesPublished: true,
      })
    ).toContain('href');
  });

  it('does not disappear while the lists of a partly published sermon load', () => {
    expect(
      render(published({ status: notUploaded, numberOfListsUploadedTo: 3 }), {
        lists: { published: 0, total: 0 },
        checking: true,
      })
    ).toContain('href');
  });

  it.each([
    ['every list', {}, 'In 4 of 4 lists', 'success'],
    ['one list', { lists: { published: 1, total: 1 } }, 'In 1 of 1 list', 'success'],
    ['a missing list', { lists: { published: 3, total: 4 } }, 'In 3 of 4 lists', 'warning'],
    [
      'an unconfirmed list',
      { lists: { published: 3, total: 4 }, unconfirmed: true },
      'In 3 of 4 lists · 1 unconfirmed',
      'warning',
    ],
    ['a status being rechecked', { lists: { published: 4, total: 4 }, checking: true }, 'Checking lists…', 'neutral'],
    ['no lists', { lists: { published: 0, total: 0 } }, 'Not in any list', 'neutral'],
  ])('reports %s beside the link', (_name, props, label, tone) => {
    const html = render(published(), props);
    expect(html).toContain(label);
    expect(html).toContain(`data-tone="${tone}"`);
  });
});
