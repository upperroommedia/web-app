import { pageWithin, readUrlState, urlChoice, urlPage, urlRows, urlSort, urlText, writeUrlState } from './useUrlState';
import { readSermonSearch, writeSermonSearch } from './useSermonSearchRouting';

const spec = {
  q: urlText,
  type: urlChoice<'' | 'series-list'>(['', 'series-list'], ''),
  sort: urlSort<'name' | 'count'>(['name', 'count'], { field: 'name', order: 'asc' }),
  page: urlPage,
  rows: urlRows,
};
const initial = { q: '', type: '', sort: { field: 'name', order: 'asc' }, page: 0, rows: 25 };

test('an empty address shows the start of the list, and the start needs no address', () => {
  expect(readUrlState('', spec)).toEqual(initial);
  expect(writeUrlState('?page=3&q=grace', spec, { page: 0, q: '' })).toBe('');
});
test('a list reads back what it wrote, next to parameters of others', () => {
  const state = {
    q: 'a & b',
    type: 'series-list',
    sort: { field: 'count', order: 'desc' },
    page: 1,
    rows: 50,
  } as const;
  const search = writeUrlState('?debug=1', spec, state);
  expect(new URLSearchParams(search).get('page')).toBe('2');
  expect(new URLSearchParams(search).get('debug')).toBe('1');
  expect(readUrlState(search, spec)).toEqual(state);
});
test.each(['page=0', 'page=-1', 'page=1.5', 'page=x', 'rows=7', 'sort=secret.asc', 'sort=name.up', 'type=other'])(
  'an edited or old address with %s falls back to the default',
  (search) => expect(readUrlState('?' + search, spec)).toEqual(initial)
);
test('a page past the end becomes the last page', () => {
  expect(pageWithin(4, 25, 51)).toBe(2);
  expect(pageWithin(4, 25, 0)).toBe(0);
  expect(pageWithin(1, 25, 51)).toBe(1);
});
test('the sermon search keeps its words, filters and page, and other parameters', () => {
  const state = {
    query: 'grace',
    page: 2,
    refinementList: { 'status.subsplash': ['UPLOADED'], 'speakers.name': ['Fr. A', 'B, C'] },
  };
  const search = writeSermonSearch('?deleteIntent=sermon', state);
  expect(readSermonSearch(search)).toEqual(state);
  expect(new URLSearchParams(search).get('deleteIntent')).toBe('sermon');
  expect(writeSermonSearch(search, {})).toBe('?deleteIntent=sermon');
  expect(readSermonSearch('?page=1&speaker=')).toEqual({});
});
