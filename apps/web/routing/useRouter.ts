import { useMemo } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';

type Query = Record<string, string | string[] | undefined>;
type Destination = string | { pathname: string; query: Query };

export function routeQuery(search: string, params: Record<string, string | undefined>): Query {
  const query: Query = Object.create(null);
  const values = new URLSearchParams(search);
  for (const key of new Set(values.keys())) {
    const all = values.getAll(key);
    query[key] = all.length === 1 ? all[0] : all;
  }
  // A search parameter must never override the identity in the URL path.
  return Object.assign(query, params);
}

export function routeHref(to: Destination): string {
  if (typeof to === 'string') return to;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(to.query)) {
    if (value !== undefined) for (const item of [value].flat()) search.append(key, item);
  }
  return to.pathname + (search.size ? '?' + search.toString() : '');
}

export function useRouter() {
  const location = useLocation();
  const params = useParams();
  const navigate = useNavigate();
  return useMemo(() => {
    const go = async (to: Destination, replace: boolean) => {
      await navigate(routeHref(to), { replace });
      return true;
    };
    return {
      pathname: location.pathname,
      asPath: location.pathname + location.search + location.hash,
      query: routeQuery(location.search, params),
      isReady: true,
      push: (to: Destination) => go(to, false),
      replace: (to: Destination) => go(to, true),
    };
  }, [location, navigate, params]);
}
