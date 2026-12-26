import { routeHref, routeQuery } from '../routing/useRouter';

describe('browser routing', () => {
  it('keeps path identity over duplicate parameters and preserves repeated filters', () => {
    const query = routeQuery('?sermonId=other&tag=a&tag=b&title=Upper+Room&__proto__=oops', { sermonId: 'real' });
    expect(query.sermonId).toBe('real');
    expect(query.tag).toEqual(['a', 'b']);
    expect(query.title).toBe('Upper Room');
    expect(Object.getPrototypeOf(query)).toBeNull();
  });

  it('round-trips callbacks and repeated keys without interpreting embedded query strings', () => {
    const callbackurl = '/admin/sermons/example?list=one&intent=edit#details';
    const href = routeHref({ pathname: '/login', query: { callbackurl, tag: ['a', 'b'], omit: undefined } });
    expect(href).toBe(
      '/login?callbackurl=%2Fadmin%2Fsermons%2Fexample%3Flist%3Done%26intent%3Dedit%23details&tag=a&tag=b'
    );
    expect(routeQuery(new URL(href, 'https://example.org').search, {}).callbackurl).toBe(callbackurl);
  });
});
