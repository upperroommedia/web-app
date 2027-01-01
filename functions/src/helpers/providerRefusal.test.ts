import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { harmlessProviderRefusal, keepRefusal, refusedProviderCall } from './providerRefusal';

const LISTS = 'https://core.subsplash.com/builder/v1/lists/private-id';
interface Call {
  url?: string;
  method?: string;
  status?: number;
  code?: string;
  headers?: Record<string, string>;
  data?: unknown;
  viaRelay?: boolean;
}
function failed({ url = LISTS, method = 'get', status, code, headers = {}, data, viaRelay }: Call): AxiosError {
  const config = {
    url: viaRelay ? 'https://relay.invalid/internal/provider-relay/x' : url,
    method,
    headers: new AxiosHeaders(),
    ...(viaRelay && { providerRelayOriginalUrl: url }),
  } as InternalAxiosRequestConfig;
  const response = status ? { status, headers, data, config, statusText: '' } : undefined;
  return new AxiosError('private-message', code, config, undefined, response);
}
const edgePage = { status: 403, data: '<html>blocked</html>' };

test.each<[string, Call]>([
  ['429', { status: 429 }],
  ['503', { status: 503 }],
  ['an edge block', edgePage],
  ['no answer', { code: 'ETIMEDOUT' }],
  ['a relay failure', { status: 502, viaRelay: true, headers: { 'x-provider-relay': 'own-error' } }],
])('%s is harmless for a read or a sign-in, never for a write', (_name, call) => {
  const signIn = { url: 'https://core.subsplash.com/accounts/v1/oauth/token', method: 'post' };
  expect(harmlessProviderRefusal(failed(call))).toMatchObject({ provider: 'subsplash' });
  expect(harmlessProviderRefusal(failed({ ...call, ...signIn }))).toMatchObject({ provider: 'subsplash' });
  for (const method of ['post', 'patch', 'put', 'delete']) {
    const write = failed({ ...call, method });
    expect(refusedProviderCall(write)).toBeDefined();
    expect(harmlessProviderRefusal(write)).toBeUndefined();
    // Nor when a friendlier error replaced it.
    expect(harmlessProviderRefusal(keepRefusal(new Error('unavailable'), write))).toBeUndefined();
  }
});

test.each<[string, Call]>([
  ['a provider error', { status: 500 }],
  ['a provider 502', { status: 502 }],
  ['a forwarded 502', { status: 502, viaRelay: true, headers: { 'x-provider-relay': 'passed-on' } }],
  ['a missing item', { status: 404 }],
  ['a plain 403', { status: 403, data: { errors: [] } }],
  ['our own cancellation', { code: 'ERR_CANCELED' }],
  ['another host', { url: 'https://storage.googleapis.com/file', status: 503 }],
])('%s is not a refusal', (_name, call) => {
  expect(refusedProviderCall(failed(call))).toBeUndefined();
});
test('other errors are not refusals', () => {
  for (const error of [undefined, null, 'text', new Error('Subsplash is unavailable'), { code: 'ETIMEDOUT' }])
    expect(harmlessProviderRefusal(error)).toBeUndefined();
});

test.each<[string, Call, string]>([
  ['direct', { status: 503 }, 'provider'],
  ['direct without an answer', { code: 'ECONNABORTED' }, 'nobody'],
  ['passed on by the relay', { status: 503, viaRelay: true, headers: { 'x-provider-relay': 'passed-on' } }, 'provider'],
  ['the relay itself', { status: 503, viaRelay: true, headers: { 'x-provider-relay': 'own-error' } }, 'relay'],
  ['a relay without the marker', { status: 503, viaRelay: true }, 'unknown'],
  ['no relay answer', { code: 'ETIMEDOUT', viaRelay: true }, 'nobody'],
])('says who answered: %s', (_name, call, answeredBy) => {
  expect(refusedProviderCall(failed(call))).toMatchObject({ answeredBy, viaRelay: Boolean(call.viaRelay) });
});

test('a friendlier error keeps the refusal without carrying the request', () => {
  const wrapper = keepRefusal(new Error('unavailable'), failed({ status: 429, headers: { 'retry-after': '20' } }));
  expect(harmlessProviderRefusal(wrapper)).toEqual({
    provider: 'subsplash',
    status: 429,
    retryAfterMs: 20_000,
    answeredBy: 'provider',
    viaRelay: false,
    edgeBlock: false,
  });
  expect(Reflect.ownKeys(wrapper).sort()).toEqual(['message', 'stack']);
});
