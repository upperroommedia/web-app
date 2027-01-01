import { getHtmlEdgeBlock } from './upstreamHttpErrors';

export type RefusingProvider = 'subsplash' | 'soundcloud';
export interface ProviderRefusal {
  provider: RefusingProvider;
  /** 0 when nothing answered. */
  status: number;
  retryAfterMs: number;
  /** Functions call providers through our own relay, which can fail by itself. `unknown` is a relay
   * without the marker header, or Cloudflare answering because it could not reach the relay. */
  answeredBy: 'provider' | 'relay' | 'nobody' | 'unknown';
  viaRelay: boolean;
  /** The provider's edge network blocked our server. */
  edgeBlock: boolean;
}
interface HttpFailure {
  isAxiosError?: boolean;
  code?: unknown;
  config?: { url?: string; method?: string; providerRelayOriginalUrl?: string };
  response?: { status?: number; headers?: Record<string, unknown>; data?: unknown };
}
const NO_ANSWER = ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_NETWORK'];
const SIGN_IN: Record<RefusingProvider, string> = {
  subsplash: '/accounts/v1/oauth/token',
  soundcloud: '/oauth/token',
};

export function providerForUrl(url: string | undefined): RefusingProvider | undefined {
  const origin = URL.canParse(url ?? '') ? new URL(url!).origin : '';
  if (origin === 'https://core.subsplash.com') return 'subsplash';
  return ['https://api.soundcloud.com', 'https://secure.soundcloud.com'].includes(origin) ? 'soundcloud' : undefined;
}

/** How long the provider asked us to wait, from seconds or a date. 0 when it did not say. */
export function retryAfterMs(headers?: Record<string, unknown>): number {
  const header = String(headers?.['retry-after'] ?? '').trim();
  const requested = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(requested) ? Math.max(0, requested) : 0;
}

// Kept beside the error, not on it: logging a wrapper must never print the request inside.
const kept = new WeakMap<object, { refusal: ProviderRefusal; harmless: boolean }>();

function answeredBy({ config, response }: HttpFailure): ProviderRefusal['answeredBy'] {
  if (!response) return 'nobody';
  if (!config?.providerRelayOriginalUrl) return 'provider';
  const marker = response.headers?.['x-provider-relay'];
  return marker === 'passed-on' ? 'provider' : marker === 'own-error' ? 'relay' : 'unknown';
}

/** Any provider call that was turned away or never got through. Says nothing about whether it had an effect. */
export function refusedProviderCall(error: unknown): ProviderRefusal | undefined {
  const remembered = kept.get(error as object);
  if (remembered) return remembered.refusal;
  const failure = (error ?? {}) as HttpFailure;
  if (!failure.isAxiosError) return;
  const viaRelay = Boolean(failure.config?.providerRelayOriginalUrl);
  const provider = providerForUrl(failure.config?.providerRelayOriginalUrl || failure.config?.url);
  const status = failure.response?.status ?? 0;
  const edgeBlock = getHtmlEdgeBlock(error) !== null;
  const refused = failure.response
    ? status === 429 ||
      status === 503 ||
      edgeBlock ||
      // The relay, or Cloudflare in front of it, did not get through to the provider.
      (viaRelay && answeredBy(failure) !== 'provider' && status >= 502)
    : NO_ANSWER.includes(String(failure.code));
  if (!provider || !refused) return;
  return {
    provider,
    status,
    retryAfterMs: retryAfterMs(failure.response?.headers),
    answeredBy: answeredBy(failure),
    viaRelay,
    edgeBlock,
  };
}

/** A refused read or sign-in, which cannot have changed any item at the provider. */
export function harmlessProviderRefusal(error: unknown): ProviderRefusal | undefined {
  const remembered = kept.get(error as object);
  if (remembered) return remembered.harmless ? remembered.refusal : undefined;
  const refusal = refusedProviderCall(error);
  if (!refusal) return;
  const config = (error as HttpFailure).config!;
  const url = new URL(config.providerRelayOriginalUrl || config.url!);
  const read = ['GET', 'HEAD'].includes((config.method ?? 'GET').toUpperCase());
  return read || url.pathname === SIGN_IN[refusal.provider] ? refusal : undefined;
}

/** Lets a friendlier error still say that a provider refused the call. */
export function keepRefusal<E extends object>(wrapper: E, original: unknown): E {
  const refusal = refusedProviderCall(original);
  if (refusal) kept.set(wrapper, { refusal, harmless: harmlessProviderRefusal(original) !== undefined });
  return wrapper;
}
