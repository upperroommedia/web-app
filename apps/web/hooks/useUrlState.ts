import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { Order } from '../context/types';

/** How one value of a list is kept in the address. Anything unreadable becomes the default. */
export interface UrlValue<T> {
  initial: T;
  parse: (value: string) => T | undefined;
  format: (value: T) => string;
}
type Spec<T> = { [K in keyof T]: UrlValue<T[K]> };
export type Sort<K extends string> = { field: K; order: Order };

/** Counted from 0 in the code and from 1 in the address, as on screen. */
export const urlPage: UrlValue<number> = {
  initial: 0,
  parse: (value) => (/^[1-9]\d{0,5}$/.test(value) ? Number(value) - 1 : undefined),
  format: (value) => String(value + 1),
};
export const urlText: UrlValue<string> = { initial: '', parse: (value) => value, format: (value) => value };
export const urlChoice = <T extends string | number>(choices: readonly T[], initial: T): UrlValue<T> => ({
  initial,
  parse: (value) => choices.find((choice) => String(choice) === value),
  format: String,
});
export const urlSort = <K extends string>(fields: readonly K[], initial: Sort<K>): UrlValue<Sort<K>> => ({
  initial,
  parse: (value) => {
    const [name, order] = value.split('.');
    const field = fields.find((choice) => choice === name);
    return field && (order === 'asc' || order === 'desc') ? { field, order } : undefined;
  },
  format: ({ field, order }) => field + '.' + order,
});
export const urlRows = urlChoice<number>([25, 50, 100], 25);

export function readUrlState<T extends object>(search: string, spec: Spec<T>): T {
  const params = new URLSearchParams(search);
  const state = {} as T;
  for (const key of Object.keys(spec) as (keyof T & string)[]) {
    const value = params.get(key);
    state[key] = (value === null ? undefined : spec[key].parse(value)) ?? spec[key].initial;
  }
  return state;
}

/** Defaults are left out, and other parameters are kept. */
export function writeUrlState<T extends object>(search: string, spec: Spec<T>, patch: Partial<T>): string {
  const params = new URLSearchParams(search);
  for (const key of Object.keys(patch) as (keyof T & string)[]) {
    const value = spec[key].format(patch[key] as T[typeof key]);
    if (value === spec[key].format(spec[key].initial)) params.delete(key);
    else params.set(key, value);
  }
  return params.size ? '?' + params.toString() : '';
}

/** Replaces the query of the page that is open, without a new step for the back button.
 * Several changes in one event build on each other instead of on the last render. */
export function useUrlSearch() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const latest = useRef(search);
  useEffect(() => {
    latest.current = search;
  }, [search]);
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const replace = useCallback(
    (change: (search: string) => string) => {
      // A list that is closing must not write to the page that replaced it, nor to its own page
      // when someone comes straight back.
      if (!open.current || window.location.pathname !== pathname) return;
      const next = change(latest.current);
      if (next === latest.current) return;
      latest.current = next;
      void navigate({ pathname, search: next }, { replace: true, preventScrollReset: true });
    },
    [navigate, pathname]
  );
  return { search, replace };
}

/** Keeps the page, search and sort of a list in the address, so a refresh or the back button
 * returns to the same place. `spec` must not change between renders. */
export function useUrlState<T extends object>(spec: Spec<T>): [T, (patch: Partial<T>) => void] {
  const { search, replace } = useUrlSearch();
  const state = useMemo(() => readUrlState(search, spec), [search, spec]);
  const update = useCallback(
    (patch: Partial<T>) => replace((current) => writeUrlState(current, spec, patch)),
    [replace, spec]
  );
  return [state, update];
}

/** A search field that answers every key at once and is committed when typing pauses. */
export function useTypedSearch(committed: string, commit: (value: string) => void): [string, (value: string) => void] {
  const [typed, setTyped] = useState(committed);
  const own = useRef(committed);
  useEffect(() => {
    // Only follow a change made elsewhere, such as the back button. Newer typing wins over our own.
    if (committed !== own.current) {
      own.current = committed;
      setTyped(committed);
    }
  }, [committed]);
  useEffect(() => {
    if (typed === own.current) return;
    const timeout = window.setTimeout(() => {
      own.current = typed;
      commit(typed);
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [typed, commit]);
  return [typed, setTyped];
}

/** The page to show while the total is unknown or after rows were removed. */
export const pageWithin = (page: number, rows: number, total: number) =>
  Math.min(page, Math.max(0, Math.ceil(total / rows) - 1));
