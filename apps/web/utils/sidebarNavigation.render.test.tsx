import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

let pathname = '/admin/activity';
let count = 0;
let admin = true;
let publisher = true;
let debugMode = false;
const watchActivity = jest.fn();
beforeEach(() => {
  debugMode = false;
  publisher = true;
  watchActivity.mockClear();
});
jest.mock('../context/user/AdminDebugContext', () => ({
  useAdminDebug: () => ({ enabled: debugMode }),
}));
jest.mock('../routing/useRouter', () => ({ useRouter: () => ({ pathname }) }));
// Preserve forwarded anchor semantics; the browser suite verifies real React Router navigation.
jest.mock('../routing/Link', () => ({
  __esModule: true,
  default: React.forwardRef<HTMLAnchorElement, React.AnchorHTMLAttributes<HTMLAnchorElement> & { passHref?: boolean }>(
    function TestLink({ passHref: _passHref, ...props }, ref) {
      return <a {...props} ref={ref} />;
    }
  ),
}));
jest.mock('../components/Image', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/UserAvatar', () => ({ __esModule: true, default: () => null }));
jest.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light', setTheme: jest.fn() }) }));
jest.mock('../hooks/useHydratedTheme', () => ({ useHydratedTheme: () => 'light' }));
jest.mock('@mui/material/useMediaQuery', () => ({ __esModule: true, default: () => false }));
jest.mock('../context/user/UserContext', () => ({
  __esModule: true,
  default: () => ({
    user: {
      role: admin ? 'admin' : publisher ? 'publisher' : 'uploader',
      isAdmin: () => admin,
      canPublish: () => admin || publisher,
    },
    logoutUser: jest.fn(),
  }),
}));
jest.mock('../hooks/useDurableJobs', () => ({
  useVisibleJobs: () => {
    watchActivity();
    return { jobs: Array.from({ length: count }), stale: false, error: null };
  },
}));
import SidebarLayout from '../layout/SidebarLayout';
function anchors() {
  const html = renderToStaticMarkup(<SidebarLayout>Page content</SidebarLayout>);
  return Array.from(html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g), ([match]) => match);
}
function namedLink(links: string[], name: string, href: string) {
  const matches = links.filter((link) => link.includes(`aria-label="${name}"`));
  expect(matches).toHaveLength(1);
  const link = matches[0];
  expect(link).toContain(`href="${href}"`);
  expect(link).not.toMatch(/<button\b|role="button"|<a\b[^>]*>[\s\S]*<a\b/);
  return link;
}
it.each([0, 1, 100])('keeps Activity a single named link with %i active jobs', (activeJobs) => {
  debugMode = true;
  count = activeJobs;
  admin = true;
  pathname = '/admin/activity';
  const link = namedLink(anchors(), 'Activity', '/admin/activity');
  expect(link).toContain('Mui-selected');
  expect(link).toMatch(/aria-hidden="true"[^>]*>[\s\S]*MuiBadge/);
  if (activeJobs) expect(link).toContain(activeJobs >= 100 ? '100+' : `>${activeJobs}<`);
});
it('keeps upload selected and publisher navigation visible without admin destinations', () => {
  count = 0;
  admin = false;
  pathname = '/';
  const links = anchors();
  expect(namedLink(links, 'Upload Sermon', '/')).toContain('Mui-selected');
  expect(links.some((link) => link.includes('href="/admin/activity"'))).toBe(false);
  namedLink(links, 'Sermons', '/admin/sermons');
  namedLink(links, 'Series', '/admin/series');
  expect(links.some((link) => link.includes('href="/admin/users"'))).toBe(false);
});
it('renders admin destinations as named anchors without nested interactive buttons', () => {
  admin = true;
  pathname = '/admin/users';
  const links = anchors();
  expect(links.some((link) => link.includes('href="/admin/activity"'))).toBe(false);
  expect(watchActivity).not.toHaveBeenCalled();
  for (const [name, path] of [
    ['Users', 'users'],
    ['Speakers', 'speakers'],
    ['Lists', 'lists'],
    ['Topics', 'topics'],
    ['Advanced', 'advanced'],
  ])
    namedLink(links, name, `/admin/${path}`);
  expect(namedLink(links, 'Users', '/admin/users')).toContain('Mui-selected');
});

it('places Activity in Administration before the other admin destinations', () => {
  admin = true;
  debugMode = true;
  const html = renderToStaticMarkup(<SidebarLayout>Page content</SidebarLayout>);
  const administration = html.indexOf('Administration');
  const activityLink = html.indexOf('aria-label="Activity"');
  const usersLink = html.indexOf('aria-label="Users"');
  expect(administration).toBeGreaterThan(-1);
  expect(activityLink).toBeGreaterThan(administration);
  expect(usersLink).toBeGreaterThan(activityLink);
});

it('keeps sermon access for uploaders without linking to restricted series management', () => {
  admin = publisher = false;
  pathname = '/';
  const links = anchors();
  namedLink(links, 'Sermons', '/admin/sermons');
  expect(links.some((link) => link.includes('href="/admin/series"'))).toBe(false);
});
