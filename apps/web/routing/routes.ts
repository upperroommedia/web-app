import type { ComponentType } from 'react';
import type { RouteObject } from 'react-router';
import type { PageLayout } from '../App';

type Page = ComponentType & { PageLayout?: PageLayout };

function page(path: string, load: () => Promise<{ default: Page }>): RouteObject {
  return {
    path,
    lazy: async () => {
      // Fetch workspace code alongside the page. Signed-out entry was already
      // redirected by initialLogin, and login never imports this code.
      const [{ default: Component }] = await Promise.all([
        load(),
        path === '/login' ? undefined : import('../WorkspaceProviders'),
      ]);
      return { Component, handle: { PageLayout: Component.PageLayout } };
    },
  };
}

export const routes: RouteObject[] = [
  page('/admin/activity/:jobId', () => import('../pages/admin/activity/[jobId]')),
  page('/admin/activity', () => import('../pages/admin/activity/index')),
  page('/admin/advanced', () => import('../pages/admin/advanced')),
  page('/admin/lists/:listId', () => import('../pages/admin/lists/[listId]')),
  page('/admin/lists', () => import('../pages/admin/lists')),
  page('/admin/sentry-smoke', () => import('../pages/admin/sentry-smoke')),
  page('/admin/series/:seriesId', () => import('../pages/admin/series/[seriesId]')),
  page('/admin/series', () => import('../pages/admin/series')),
  page('/admin/sermons/:sermonId/edit', () => import('../pages/admin/sermons/[sermonId]/edit')),
  page('/admin/sermons/:sermonId', () => import('../pages/admin/sermons/[sermonId]')),
  page('/admin/sermons', () => import('../pages/admin/sermons')),
  page('/admin/simulation/:jobId', () => import('../pages/admin/simulation/[jobId]')),
  page('/admin/speakers/:speakerId', () => import('../pages/admin/speakers/[speakerId]')),
  page('/admin/speakers', () => import('../pages/admin/speakers')),
  page('/admin/topics', () => import('../pages/admin/topics')),
  page('/admin/users', () => import('../pages/admin/users')),
  page('/admin/youtube-auth', () => import('../pages/admin/youtube-auth')),
  page('/auth/soundcloud/callback', () => import('../pages/auth/soundcloud/callback')),
  page('/auth/soundcloud/sandbox', () => import('../pages/auth/soundcloud/sandbox')),
  page('/', () => import('../pages/index')),
  page('/invite/claim', () => import('../pages/invite/claim')),
  page('/invite/success', () => import('../pages/invite/success')),
  page('/login', () => import('../pages/login')),
  page('/profile', () => import('../pages/profile')),
];
