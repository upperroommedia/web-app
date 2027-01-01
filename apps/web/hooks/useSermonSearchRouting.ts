import { useEffect, useMemo, useRef } from 'react';
import type { InstantSearchProps } from 'react-instantsearch';
import { urlPage, urlText, useUrlSearch } from './useUrlState';

type Refinements = Record<string, string[]>;
export type SermonSearchState = { query?: string; page?: number; refinementList?: Refinements };
const filters = {
  subsplash: 'status.subsplash',
  soundcloud: 'status.soundCloud',
  speaker: 'speakers.name',
} as const;

/** Every other parameter of the page is kept. */
export function writeSermonSearch(search: string, { query, page, refinementList }: SermonSearchState): string {
  const params = new URLSearchParams(search);
  for (const key of ['q', 'page', ...Object.keys(filters)]) params.delete(key);
  if (query) params.set('q', query);
  for (const [key, attribute] of Object.entries(filters))
    for (const value of refinementList?.[attribute] ?? []) params.append(key, value);
  // InstantSearch counts pages from 1, as the address does.
  if (page && page > 1) params.set('page', urlPage.format(page - 1));
  return params.size ? '?' + params.toString() : '';
}

export function readSermonSearch(search: string): SermonSearchState {
  const params = new URLSearchParams(search);
  const refinementList: Refinements = {};
  for (const [key, attribute] of Object.entries(filters)) {
    const values = params.getAll(key).filter(Boolean);
    if (values.length) refinementList[attribute] = values;
  }
  const query = urlText.parse(params.get('q') ?? '');
  const page = urlPage.parse(params.get('page') ?? '');
  return {
    ...(query ? { query } : {}),
    ...(page ? { page: page + 1 } : {}),
    ...(Object.keys(refinementList).length ? { refinementList } : {}),
  };
}

/** Keeps the sermon search in the address through the router of the app, so a refresh, the back
 * button and a new search view (another upload) return to the same place. Each view gets its own
 * router, so that only the one that is open writes the address. */
export function useSermonSearchRouting(view: string): InstantSearchProps['routing'] {
  const { search, replace } = useUrlSearch();
  const current = useRef(search);
  const changed = useRef<((state: SermonSearchState) => void) | undefined>(undefined);
  useEffect(() => {
    if (current.current === search) return;
    current.current = search;
    changed.current?.(readSermonSearch(search));
  }, [search]);
  return useMemo(() => {
    let listener: ((state: SermonSearchState) => void) | undefined;
    const router = {
      $$type: 'urm.sermons',
      read: () => readSermonSearch(current.current),
      write: (state: SermonSearchState) => {
        // Only the view that is open. One that closes may still report an empty search.
        if (!listener || changed.current !== listener) return;
        replace((value) => (current.current = writeSermonSearch(value, state)));
      },
      createURL: (state: SermonSearchState) => writeSermonSearch(current.current, state),
      onUpdate: (callback: (state: SermonSearchState) => void) => {
        listener = callback;
        changed.current = callback;
      },
      // React may start a view twice and then close the first, which shares this router.
      dispose: () => undefined,
    };
    return {
      router,
      stateMapping: {
        stateToRoute: (ui: { [index: string]: SermonSearchState }) => ui.sermons ?? {},
        routeToState: (route: SermonSearchState) => ({ sermons: route }),
      },
    } as unknown as InstantSearchProps['routing'];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new view needs a new router
  }, [replace, view]);
}
