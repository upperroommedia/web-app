// Avoid downloading the uploader or admin route just to discover a signed-out
// visitor. AppLayout still enforces its own session and authorization checks.
export function initialLogin(location: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  const { pathname, search, hash } = location;
  if (pathname !== '/' && pathname !== '/uploader' && !/^\/admin(?:\/|$)/.test(pathname)) return;
  const path = pathname === '/uploader' ? '/' : pathname;
  return '/login?callbackurl=' + encodeURIComponent(path + search + hash);
}
