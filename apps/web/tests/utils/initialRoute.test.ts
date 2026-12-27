import { initialLogin } from '../../routing/initialRoute';

describe('signed-out entry', () => {
  it('preserves the entire internal path including a nested query and fragment', () => {
    const next = initialLogin({ pathname: '/admin/sermons/abc', search: '?preview=a%26b', hash: '#media' });
    expect(new URL(next!, 'https://example.org').searchParams.get('callbackurl')).toBe(
      '/admin/sermons/abc?preview=a%26b#media'
    );
  });

  it.each(['/login', '/invite/claim', '/auth/soundcloud/callback', '/profile', '/administrator', '//elsewhere'])(
    'leaves %s alone',
    (pathname) => {
      expect(initialLogin({ pathname, search: '', hash: '' })).toBeUndefined();
    }
  );

  it.each(['/', '/uploader'])('returns to the uploader from %s', (pathname) => {
    expect(initialLogin({ pathname, search: '', hash: '' })).toBe('/login?callbackurl=%2F');
  });
});
