import rawAxios, { AxiosHeaders, type AxiosRequestConfig, type AxiosResponse, type RawAxiosHeaders } from 'axios';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  getProviderExecutionProfile,
  assertSandboxCatalogReady,
  sandboxProfileDocumentPath,
  type SandboxProviderProfile,
} from './profile';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { getDurablePublishingJobId, getPublishingSourceStepIds } from '../temporal/publishing/durableOperationContext';
import { providerForUrl, refusedProviderCall } from '../helpers/providerRefusal';
import type { SandboxRequestContext, StageAssetRef } from './types';

const context = new AsyncLocalStorage<SandboxRequestContext>();
export const withSandboxRequestContext = <T>(value: SandboxRequestContext, run: () => Promise<T>): Promise<T> =>
  context.run(value, run);
export function sandboxRequestContext(): SandboxRequestContext | undefined {
  const active = context.getStore();
  if (active) return { ...active, sourceStepIds: active.sourceStepIds && [...active.sourceStepIds] };
  const jobId = getDurablePublishingJobId();
  if (!jobId) return undefined;
  return { jobId, sourceStepIds: getPublishingSourceStepIds(jobId) };
}
export function currentSandboxProfile(): SandboxProviderProfile | undefined {
  const profile = getProviderExecutionProfile();
  return profile.mode === 'sandbox' ? profile : undefined;
}
async function requireReady(profile: SandboxProviderProfile): Promise<void> {
  const marker = await firebaseAdmin.firestore().doc(sandboxProfileDocumentPath(profile)).get();
  assertSandboxCatalogReady(profile, marker.data());
}
const fail = (message: string): never => {
  throw Object.assign(new Error(message), { code: 'PROVIDER_SANDBOX_TRANSPORT_REQUIRED' });
};
export const SANDBOX_MEDIA_ORIGIN = 'https://provider-sandbox.invalid';
const providerFor = (url: URL) => providerForUrl(url.origin);
const safeStageInput = (url: URL): boolean => {
  const buckets = ['urm-app-staging.firebasestorage.app', 'urm-app-staging.appspot.com', 'urm-app-staging-images'];
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
  if (url.origin === 'https://storage.googleapis.com')
    return buckets.includes(decodeURIComponent(url.pathname.split('/')[1] ?? ''));
  if (url.origin === 'https://firebasestorage.googleapis.com') {
    const match = /^\/v0\/b\/([^/]+)\/o\/.+/.exec(url.pathname);
    return Boolean(match && buckets.includes(decodeURIComponent(match[1])));
  }
  return false;
};
function requestUrl(config: AxiosRequestConfig): URL {
  if (typeof config.url !== 'string') return fail('An absolute provider URL is required');
  const url = new URL(config.url.trim());
  if (url.username || url.password || url.hash || config.baseURL) return fail('Provider URL authority is invalid');
  return url;
}
// Restrict logs to fixed labels. Never log URLs, payloads, tokens or provider IDs.
const ROUTES = {
  subsplash: [
    'accounts/v1/oauth/token',
    'builder/v1/list-rows',
    'builder/v1/lists',
    'files/v1/audios',
    'files/v1/images',
    'transcoder/v1/jobs',
    'media/v1/media-items',
    'media/v1/media-series',
    'tags/v1/tags',
  ],
  soundcloud: ['oauth/token', 'me', 'tracks', 'playlists'],
};
function callLabels(config: AxiosRequestConfig): { route: string; method: string } {
  const method = (config.method ?? 'GET').toUpperCase();
  let route = 'other';
  try {
    const url = new URL(config.url ?? '');
    const provider = providerFor(url);
    route = provider
      ? ROUTES[provider].find((path) => url.pathname === '/' + path || url.pathname.startsWith('/' + path + '/')) ??
        provider
      : 'transfer';
  } catch {
    /* Invalid URLs are handled by the transport. */
  }
  return { route, method: /^(GET|PUT|DELETE|POST|PATCH|HEAD|OPTIONS)$/.test(method) ? method : 'other' };
}
async function reportRefusal<R>(config: AxiosRequestConfig, send: () => Promise<R>): Promise<R> {
  try {
    return await send();
  } catch (error) {
    const refusal = refusedProviderCall(error);
    if (refusal) {
      const { route, method } = callLabels(config);
      console.warn(JSON.stringify({ event: 'provider_refused', ...refusal, operation: `${method} ${route}` }));
    }
    throw error;
  }
}
async function timedProviderCall<R>(config: AxiosRequestConfig, call: () => Promise<R>): Promise<R> {
  const send = () => reportRefusal(config, call);
  // The worker supplies this scope for both sandbox and live activities.
  // Legacy traffic must never consult the durable publishing context.
  const jobId = context.getStore()?.jobId;
  if (!jobId) return send();
  const mode = getProviderExecutionProfile().mode;
  const { route, method } = callLabels(config);
  const start = performance.now();
  let status = 0;
  try {
    const result = await send();
    status = Number((result as AxiosResponse)?.status) || 0;
    return result;
  } catch (error) {
    if (rawAxios.isAxiosError?.(error)) status = error.response?.status ?? 0;
    throw error;
  } finally {
    console.info(
      JSON.stringify({
        stage: 'publishing-http',
        jobId,
        mode,
        route,
        method,
        status,
        durationMs: Math.round(performance.now() - start),
      })
    );
  }
}
async function request<T = any, R = AxiosResponse<T>, D = any>(
  input: AxiosRequestConfig<D> | string,
  options?: AxiosRequestConfig<D>
): Promise<R> {
  const config = typeof input === 'string' ? { ...options, url: input } : input;
  return timedProviderCall(config, () => transport<T, R, D>(input, options));
}
async function transport<T = any, R = AxiosResponse<T>, D = any>(
  input: AxiosRequestConfig<D> | string,
  options?: AxiosRequestConfig<D>
): Promise<R> {
  const config: AxiosRequestConfig<D> = typeof input === 'string' ? { ...options, url: input } : input;
  const profile = getProviderExecutionProfile();
  if (profile.mode === 'live') return (await rawAxios(config)) as R;
  const url = requestUrl(config),
    method = (config.method ?? 'GET').toUpperCase();
  const headers = AxiosHeaders.from(config.headers as RawAxiosHeaders | AxiosHeaders | undefined);
  const scope = sandboxRequestContext();
  let response: { status: number; data: unknown; headers: Record<string, string> };
  if (url.origin === 'https://secure.soundcloud.com' && url.pathname === '/oauth/token' && method === 'POST') {
    const { exchangeSandboxSoundCloudToken } = await import('./oauth');
    const payload =
      typeof config.data === 'string'
        ? new URLSearchParams(config.data)
        : config.data instanceof URLSearchParams
        ? config.data
        : fail('Synthetic OAuth requires an encoded grant');
    response = { status: 200, data: await exchangeSandboxSoundCloudToken(profile, payload), headers: {} };
  } else if (url.origin === 'https://api.soundcloud.com' && url.pathname === '/me' && method === 'GET') {
    const { verifySandboxSoundCloudAccessToken } = await import('./oauth');
    const authorization = headers.get('Authorization');
    const token = typeof authorization === 'string' ? /^(?:OAuth|Bearer) (\S+)$/.exec(authorization)?.[1] : undefined;
    if (!token) return fail('Synthetic SoundCloud authorization is required');
    response = { status: 200, data: await verifySandboxSoundCloudAccessToken(profile, token), headers: {} };
  } else if (url.origin === SANDBOX_MEDIA_ORIGIN) {
    await requireReady(profile);
    if (!scope) return fail('Sandbox uploads require the trusted durable job context');
    if (method !== 'PUT' || !config.data || typeof (config.data as any)[Symbol.asyncIterator] !== 'function')
      return fail('Virtual provider uploads require a bounded byte stream');
    const { uploadSandboxAllocation } = await import('./service');
    const type = headers.get('Content-Type'),
      length = headers.get('Content-Length');
    response = await uploadSandboxAllocation(
      profile,
      url.toString(),
      config.data as unknown as AsyncIterable<Uint8Array>,
      {
        contentType: typeof type === 'string' ? type : '',
        ...(length !== undefined && length !== null ? { contentLength: Number(length) } : {}),
        maxBytes: 25 * 1024 * 1024,
      },
      scope
    );
  } else {
    const provider = providerFor(url);
    if (provider) {
      await requireReady(profile);
      const authorization = headers.get('Authorization');
      if (provider === 'soundcloud') {
        const { verifySandboxSoundCloudAccessToken } = await import('./oauth');
        const token =
          typeof authorization === 'string' ? /^(?:OAuth|Bearer) (\S+)$/.exec(authorization)?.[1] : undefined;
        if (!token) return fail('Synthetic SoundCloud authorization is required');
        await verifySandboxSoundCloudAccessToken(profile, token);
      } else if (authorization !== `Bearer provider-sandbox:${profile.profileId}:subsplash`) {
        return fail('Synthetic Subsplash authorization is required');
      }
      if (!['GET', 'HEAD'].includes(method) && !scope)
        return fail('Sandbox mutations require the trusted durable job context');
      const { handleSandboxRequest } = await import('./service');
      response = await handleSandboxRequest(profile, {
        provider,
        method,
        url: url.toString(),
        data: config.data,
        params: config.params,
        context: scope,
      });
    } else if (method === 'GET' && safeStageInput(url)) {
      // Source media is genuine staging data; never forward provider authorization to it.
      return (await rawAxios.request({ ...config, headers: {}, maxRedirects: 0 })) as R;
    } else return fail('Staging provider requests cannot leave the isolated simulator');
  }
  const result: AxiosResponse = {
    ...response,
    statusText: String(response.status),
    config: { ...config, headers },
    headers: response.headers,
  };
  const validate = config.validateStatus ?? ((status: number) => status >= 200 && status < 300);
  if (!validate(response.status))
    throw new rawAxios.AxiosError(
      'Simulated provider request rejected',
      'ERR_BAD_RESPONSE',
      result.config,
      undefined,
      result
    );
  return result as R;
}
type ProviderHttpClient = typeof request &
  Pick<
    typeof rawAxios,
    | 'get'
    | 'post'
    | 'put'
    | 'patch'
    | 'delete'
    | 'head'
    | 'options'
    | 'request'
    | 'postForm'
    | 'putForm'
    | 'patchForm'
    | 'isAxiosError'
    | 'AxiosError'
    | 'AxiosHeaders'
    | 'isCancel'
    | 'CancelToken'
    | 'interceptors'
    | 'defaults'
  > & { create(): never };
const providerHttp = Object.assign(request, {
  isAxiosError: rawAxios.isAxiosError,
  AxiosError: rawAxios.AxiosError,
  AxiosHeaders,
  isCancel: rawAxios.isCancel,
  CancelToken: rawAxios.CancelToken,
  interceptors: rawAxios.interceptors,
  defaults: rawAxios.defaults,
  request,
  get: async (url: string, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'GET' }, () => rawAxios.get(url, config))
      : request({ ...config, url, method: 'GET' }),
  delete: async (url: string, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'DELETE' }, () => rawAxios.delete(url, config))
      : request({ ...config, url, method: 'DELETE' }),
  head: async (url: string, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'HEAD' }, () => rawAxios.head(url, config))
      : request({ ...config, url, method: 'HEAD' }),
  options: async (url: string, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'OPTIONS' }, () => rawAxios.options(url, config))
      : request({ ...config, url, method: 'OPTIONS' }),
  post: async (url: string, data?: unknown, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'POST' }, () => rawAxios.post(url, data, config))
      : request({ ...config, url, data, method: 'POST' }),
  put: async (url: string, data?: unknown, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'PUT' }, () => rawAxios.put(url, data, config))
      : request({ ...config, url, data, method: 'PUT' }),
  patch: async (url: string, data?: unknown, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'PATCH' }, () => rawAxios.patch(url, data, config))
      : request({ ...config, url, data, method: 'PATCH' }),
  postForm: async (url: string, data?: unknown, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'POST' }, () => rawAxios.postForm(url, data, config))
      : request({ ...config, url, data, method: 'POST' }),
  putForm: async (url: string, data?: unknown, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'PUT' }, () => rawAxios.putForm(url, data, config))
      : request({ ...config, url, data, method: 'PUT' }),
  patchForm: async (url: string, data?: unknown, config?: AxiosRequestConfig) =>
    getProviderExecutionProfile().mode === 'live'
      ? timedProviderCall({ url, method: 'PATCH' }, () => rawAxios.patchForm(url, data, config))
      : request({ ...config, url, data, method: 'PATCH' }),
  create: () => fail('Independent provider HTTP clients bypass the isolated transport'),
}) as unknown as ProviderHttpClient;
export default providerHttp;

/** Native-fetch readiness must use this boundary too; virtual media never enters DNS. */
export async function probeSandboxProviderMedia(url: string): Promise<boolean | undefined> {
  const profile = currentSandboxProfile();
  if (!profile) return undefined;
  const parsed = new URL(url);
  if (parsed.origin !== SANDBOX_MEDIA_ORIGIN) return fail('Simulated provider media must use an owned virtual URL');
  await requireReady(profile);
  const { probeSandboxMedia } = await import('./service');
  const proof = await probeSandboxMedia(profile, parsed.toString(), { maxBytes: 1024 }, sandboxRequestContext());
  return proof.ok && proof.size > 0 && /^audio\//.test(proof.contentType);
}

export async function sandboxStageAsset(input: string, defaultBucket?: string): Promise<StageAssetRef> {
  const profile = currentSandboxProfile();
  if (!profile) return fail('Sandbox asset resolution is not available in production');
  await requireReady(profile);
  const { resolveStageAsset } = await import('./assets');
  return resolveStageAsset(profile, input, defaultBucket);
}
export async function sandboxTrackMutation(
  input: { trackId?: string; metadata: Record<string, unknown>; audio?: StageAssetRef; artwork?: StageAssetRef },
  accessToken: string
): Promise<any> {
  const profile = currentSandboxProfile();
  if (!profile) return fail('Sandbox track mutation is not available in production');
  await requireReady(profile);
  const { verifySandboxSoundCloudAccessToken } = await import('./oauth');
  await verifySandboxSoundCloudAccessToken(profile, accessToken);
  const service = await import('./service');
  const scope = sandboxRequestContext();
  if (!scope) return fail('Sandbox tracks require the trusted durable job context');
  const response = input.trackId
    ? await service.updateSandboxSoundCloudTrack(profile, input, scope)
    : await service.createSandboxSoundCloudTrack(profile, input, scope);
  return response.data;
}

/** Preserve the real provider's bounded GET readiness protocol in production. */
export async function probeProviderAudioUrl(initial: string, token: string): Promise<boolean> {
  const simulated = await probeSandboxProviderMedia(initial);
  if (simulated !== undefined) return simulated;
  let url = new URL(initial);
  for (let redirects = 0; redirects < 5; redirects += 1) {
    if (url.protocol !== 'https:') return false;
    const headers: Record<string, string> = { Range: 'bytes=0-1023' };
    if (url.hostname === 'core.subsplash.com') headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) return false;
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return false;
    }
    const mime = response.headers.get('content-type') ?? '';
    const reader = response.body.getReader();
    try {
      const first = await reader.read();
      return (
        !first.done && first.value.byteLength > 0 && (/^audio\//.test(mime) || /^application\/octet-stream/.test(mime))
      );
    } finally {
      await reader.cancel();
    }
  }
  return false;
}
