import { assertSynchronousProviderMutationCompleted } from './temporal/publishing/providerMutationCompletion';
import { assertProviderMutationTransportAllowed } from './temporal/publishing/providerTransportPolicy';
/**
 * SoundCloud API client for upload, update, and delete of tracks.
 * Uses OAuth 2.1 access token (Authorization: OAuth <token>).
 *
 * OAuth access tokens are managed by the SoundCloud auth helpers, which store
 * refresh state server-side and refresh access tokens automatically.
 */

import axios from './providerSandbox/http';
import { currentSandboxProfile, sandboxStageAsset, sandboxTrackMutation } from './providerSandbox/http';
import { AxiosError, isAxiosError } from 'axios';
import FormData from 'form-data';
import { Bucket } from '@google-cloud/storage';
import { createSoundCloudReconnectRequiredError } from './soundcloudAuthErrors';
import { getHtmlEdgeBlock } from './helpers/upstreamHttpErrors';
import { HttpsError } from 'firebase-functions/v2/https';
import { basename, extname } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from 'firebase-functions/v2';

const SOUNDCLOUD_API_BASE = 'https://api.soundcloud.com';

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `OAuth ${accessToken}`,
    Accept: 'application/json; charset=utf-8',
  };
}

/** Stable original owner binding for a provider creation, independent of later OAuth reconnects. */
export const normalizeSoundCloudAccountId = (account: { urn?: unknown; id?: unknown; id_str?: unknown }): string => {
  const urn = typeof account.urn === 'string' ? /^soundcloud:users:([0-9]+)$/.exec(account.urn.trim())?.[1] : undefined;
  const numeric =
    urn ??
    (typeof account.id_str === 'string' && /^[0-9]+$/.test(account.id_str) ? account.id_str : undefined) ??
    (typeof account.id === 'number' && Number.isSafeInteger(account.id) && account.id >= 0
      ? String(account.id)
      : typeof account.id === 'string' && /^[0-9]+$/.test(account.id)
      ? account.id
      : undefined);
  if (!numeric) throw new Error('SoundCloud account response is missing a stable user identifier.');
  return `soundcloud:users:${numeric}`;
};
export const getAuthenticatedSoundCloudAccountId = async (accessToken: string): Promise<string> =>
  normalizeSoundCloudAccountId(
    (await axios.get(`${SOUNDCLOUD_API_BASE}/me`, { headers: authHeaders(accessToken), timeout: 30_000 })).data ?? {}
  );

export interface UploadTrackParams {
  bucket: Bucket;
  audioStoragePath: string;
  audioGeneration?: string;
  imageSource?: string;
  title: string;
  tags: string[];
  description: string;
  /** Authenticated provider metadata copied during an explicitly approved replacement. */
  providerMetadata?: Record<string, string | boolean | number>;
}

type SoundCloudTrackResponse = {
  urn?: string;
  id?: string | number;
  id_str?: string;
  permalink_url?: string;
};

export interface SoundCloudTrackResult {
  trackIdentifier: string;
  permalinkUrl?: string;
}

export const normalizeSoundCloudApiError = (error: unknown): never => {
  if (getHtmlEdgeBlock(error)) {
    throw new HttpsError(
      'unavailable',
      'SoundCloud temporarily blocked the track request from our server. Please retry shortly.'
    );
  }
  if (isAxiosError(error) && error.response?.status === 401) {
    throw createSoundCloudReconnectRequiredError(
      'SoundCloud authorization is missing or expired. Reconnect SoundCloud from Admin > Advanced and try again.'
    );
  }

  throw error;
};

export const isSoundCloudTrackNotFoundError = (error: unknown): boolean =>
  isAxiosError(error) && error.response?.status === 404;

function encodeTrackIdentifier(trackIdentifier: string): string {
  return encodeURIComponent(trackIdentifier);
}

function getTrackIdentifier(track: SoundCloudTrackResponse | undefined): string | null {
  if (!track) {
    return null;
  }

  if (typeof track.urn === 'string' && track.urn.trim().length > 0) {
    return track.urn.trim();
  }

  if (typeof track.id_str === 'string' && track.id_str.trim().length > 0) {
    return track.id_str.trim();
  }

  if (typeof track.id === 'number') {
    return String(track.id);
  }

  if (typeof track.id === 'string' && track.id.trim().length > 0) {
    return track.id.trim();
  }

  return null;
}

/**
 * SoundCloud tag_list is space-separated. Multi-word tags are often quoted.
 */
export function formatTagList(tags: string[]): string {
  return tags.map((t) => (t.includes(' ') ? `"${t}"` : t)).join(' ');
}

type MultipartStreamSource = {
  stream: Readable;
  filename: string;
  contentType: string;
  knownLength?: number;
};

const parseKnownLength = (rawValue: unknown): number | undefined => {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue >= 0) {
    return rawValue;
  }

  if (typeof rawValue !== 'string') {
    return undefined;
  }

  const parsed = Number.parseInt(rawValue.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

export const inferMultipartFilename = (value: string, fallback: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return fallback;
  }

  const candidate = basename(trimmed);
  if (!candidate) {
    return fallback;
  }

  if (extname(candidate)) {
    return candidate;
  }

  const fallbackExtension = extname(fallback);
  return fallbackExtension ? `${candidate}${fallbackExtension}` : candidate;
};

const inferFilenameFromUrl = (source: string, fallback: string): string => {
  try {
    const url = new URL(source);
    return inferMultipartFilename(decodeURIComponent(url.pathname), fallback);
  } catch {
    return fallback;
  }
};

const inferImageContentTypeFromFilename = (filename: string): string => {
  const extension = extname(filename).toLowerCase();
  switch (extension) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.jpeg':
    case '.jpg':
    default:
      return 'image/jpeg';
  }
};

async function createBucketStreamSource(
  bucket: Bucket,
  storagePath: string,
  fallbackFilename: string,
  fallbackContentType: string,
  generation?: string
): Promise<MultipartStreamSource> {
  const file = bucket.file(storagePath);
  const [metadata] = await file.getMetadata();
  const filename = inferMultipartFilename(storagePath, fallbackFilename);
  let stream: Readable;
  if (generation === undefined) {
    stream = file.createReadStream();
  } else {
    if (!/^[1-9][0-9]{0,29}$/.test(generation) || metadata.generation !== generation)
      throw new Error('The retained audio generation changed.');
    try {
      // Keep the generation as a decimal string. The SDK FileOptions value
      // is coerced to Number, which can select a different object generation.
      const [url] = await file.getSignedUrl({
        action: 'read',
        version: 'v4',
        expires: Date.now() + 60_000,
        queryParams: { generation },
      });
      const source = await axios.get<Readable>(url, { responseType: 'stream', timeout: 60_000, maxRedirects: 0 });
      stream = source.data;
    } catch {
      throw new Error('The retained audio could not be opened.');
    }
  }
  return {
    stream,
    filename,
    contentType: metadata.contentType || fallbackContentType,
    knownLength: parseKnownLength(metadata.size),
  };
}

async function createImageSourceStream(bucket: Bucket, source: string): Promise<MultipartStreamSource> {
  if (/^https?:\/\//i.test(source)) {
    const response = await axios.get<Readable>(source, { responseType: 'stream', timeout: 60_000 });
    const filename = inferFilenameFromUrl(source, 'artwork.jpg');
    return {
      stream: response.data,
      filename,
      contentType:
        (typeof response.headers['content-type'] === 'string' && response.headers['content-type']) ||
        inferImageContentTypeFromFilename(filename),
      knownLength: parseKnownLength(response.headers['content-length']),
    };
  }

  return createBucketStreamSource(bucket, source, 'artwork.jpg', inferImageContentTypeFromFilename(source));
}

/** Preparation performs only source reads. A provider creation receipt must wrap post(), not this function. */
export interface PreparedSoundCloudUpload {
  post(accessToken: string): Promise<SoundCloudTrackResult>;
  dispose(): void;
}
export async function prepareMultipartUpload(params: UploadTrackParams): Promise<PreparedSoundCloudUpload> {
  return prepareUploadAttempt(params, true);
}

async function prepareUploadAttempt(params: UploadTrackParams, canRetry: boolean): Promise<PreparedSoundCloudUpload> {
  if (currentSandboxProfile()) {
    // Resolve exact source generations before the receipt-wrapped post; do not create
    // FormData or buffer/parse the audio. The engine reads the bounded Storage stream.
    const audio = await sandboxStageAsset(params.audioStoragePath, params.bucket.name);
    if (params.audioGeneration !== undefined && audio.generation !== params.audioGeneration)
      throw new Error('The retained audio generation changed.');
    const artwork = params.imageSource ? await sandboxStageAsset(params.imageSource, params.bucket.name) : undefined;
    let disposed = false,
      posted = false;
    return {
      dispose: () => {
        disposed = true;
      },
      async post(accessToken) {
        if (disposed || posted) throw new Error('A prepared SoundCloud upload can only be posted once.');
        posted = true;
        assertProviderMutationTransportAllowed('soundcloud');
        const track = await sandboxTrackMutation(
          {
            audio,
            artwork,
            metadata: {
              ...params.providerMetadata,
              title: params.title,
              tag_list: formatTagList(params.tags),
              description: params.description,
            },
          },
          accessToken
        );
        const trackIdentifier = getTrackIdentifier(track);
        if (!trackIdentifier) throw new Error('Simulated upload response is missing track identity');
        return {
          trackIdentifier,
          ...(typeof track.permalink_url === 'string' ? { permalinkUrl: track.permalink_url } : {}),
        };
      },
    };
  }
  const streams: Readable[] = [];
  const form = new FormData();
  let disposed = false;
  let posted = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const stream of streams) stream.destroy();
    // FormData's delayed wrappers can keep source listeners alive after a cached receipt replay.
    form.destroy();
  };
  try {
    const audioSource = await createBucketStreamSource(
      params.bucket,
      params.audioStoragePath,
      'audio.mp3',
      'audio/mpeg',
      params.audioGeneration
    );
    streams.push(audioSource.stream);
    form.append('track[title]', params.title);
    // A relay lookup by ID alone must never substitute a different object generation.
    const sermonId = /^intro-outro-sermons\/([a-zA-Z0-9_-]{1,128})$/.exec(params.audioStoragePath)?.[1];
    const relayAudio =
      process.env.GCLOUD_PROJECT === 'urm-app' &&
      process.env.PROVIDER_EGRESS_RELAY_TOKEN?.trim() &&
      !params.audioGeneration &&
      (audioSource.knownLength ?? 0) >= 80 * 1024 * 1024 &&
      sermonId;
    if (!relayAudio)
      form.append('track[asset_data]', audioSource.stream, {
        filename: audioSource.filename,
        contentType: audioSource.contentType,
        knownLength: audioSource.knownLength,
      });
    form.append('track[tag_list]', formatTagList(params.tags));
    form.append('track[description]', params.description);
    const preservable = [
      'sharing',
      'embeddable_by',
      'purchase_url',
      'genre',
      'label_name',
      'release',
      'release_date',
      'streamable',
      'downloadable',
      'license',
      'commentable',
      'reveal_stats',
      'reveal_comments',
      'isrc',
      'artist',
    ];
    for (const field of preservable) {
      const value = params.providerMetadata?.[field];
      if (value !== undefined) form.append(`track[${field}]`, String(value));
    }

    if (params.imageSource) {
      const imageSource = await createImageSourceStream(params.bucket, params.imageSource);
      streams.push(imageSource.stream);
      form.append('track[artwork_data]', imageSource.stream, {
        filename: imageSource.filename,
        contentType: imageSource.contentType,
        knownLength: imageSource.knownLength,
      });
    }

    return {
      dispose,
      async post(accessToken) {
        if (disposed || posted) throw new Error('A prepared SoundCloud upload can only be posted once.');
        posted = true;
        assertProviderMutationTransportAllowed('soundcloud');
        let resp;
        try {
          resp = await axios.post(`${SOUNDCLOUD_API_BASE}/tracks`, form, {
            headers: {
              ...authHeaders(accessToken),
              ...form.getHeaders(),
              ...(relayAudio
                ? { 'x-urm-sermon-id': relayAudio, 'x-urm-audio-bytes': String(audioSource.knownLength) }
                : {}),
            },
            maxRedirects: 0,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
            timeout: 540_000,
          });
        } catch (error) {
          // Only an explicit HTML rejection of this POST is replayable. Keep both
          // attempts inside one provider receipt. Never retry an ambiguous outcome.
          if (
            !isAxiosError(error) ||
            error.config?.method !== 'post' ||
            error.response?.status !== 400 ||
            typeof error.response.data !== 'string' ||
            !/^\s*<(?:!doctype|html)\b/i.test(error.response.data)
          )
            throw error;
          dispose();
          if (!canRetry)
            throw new HttpsError('unavailable', 'SoundCloud temporarily rejected the upload. Please retry shortly.', {
              code: 'SOUNDCLOUD_UPLOAD_EDGE_REJECTED',
              upstream_status: 400,
            });
          logger.warn('SoundCloud upload edge rejected the request; retrying once', { upstream_status: 400 });
          await delay(250);
          const next = await prepareUploadAttempt(params, false);
          try {
            return await next.post(accessToken);
          } finally {
            next.dispose();
          }
        }

        const trackIdentifier = getTrackIdentifier(resp.data);
        if (trackIdentifier == null) {
          throw new Error('SoundCloud upload response missing track identifier');
        }
        return {
          trackIdentifier,
          ...(typeof resp.data?.permalink_url === 'string' && resp.data.permalink_url.trim().length > 0
            ? { permalinkUrl: resp.data.permalink_url.trim() }
            : {}),
        };
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Backwards-compatible direct upload; every allocated source stream is closed on all outcomes. */
export async function uploadTrack(accessToken: string, params: UploadTrackParams): Promise<SoundCloudTrackResult> {
  const upload = await prepareMultipartUpload(params);
  try {
    return await upload.post(accessToken);
  } finally {
    upload.dispose();
  }
}

export interface UpdateTrackParams {
  title?: string;
  description?: string;
  tags?: string[];
  imageSource?: string;
  bucket?: Bucket;
}

/**
 * Update track metadata. Uses JSON body when no image; uses multipart when
 * imageSource and bucket are provided.
 */
export async function updateTrack(
  accessToken: string,
  trackId: string,
  params: UpdateTrackParams
): Promise<SoundCloudTrackResult | undefined> {
  assertProviderMutationTransportAllowed('soundcloud');
  const trackIdentifier = trackId.trim();
  if (currentSandboxProfile()) {
    const artwork =
      params.imageSource && params.bucket ? await sandboxStageAsset(params.imageSource, params.bucket.name) : undefined;
    const track = await sandboxTrackMutation(
      {
        trackId: trackIdentifier,
        artwork,
        metadata: {
          ...(params.title != null ? { title: params.title } : {}),
          ...(params.description != null ? { description: params.description } : {}),
          ...(params.tags != null ? { tag_list: formatTagList(params.tags) } : {}),
        },
      },
      accessToken
    );
    return {
      trackIdentifier,
      ...(typeof track.permalink_url === 'string' ? { permalinkUrl: track.permalink_url } : {}),
    };
  }
  const hasArtwork = params.imageSource && params.bucket;
  if (hasArtwork) {
    const form = new FormData();
    if (params.title != null) form.append('track[title]', params.title);
    if (params.description != null) form.append('track[description]', params.description);
    if (params.tags != null) form.append('track[tag_list]', formatTagList(params.tags));
    const imageSource = await createImageSourceStream(params.bucket!, params.imageSource!);
    form.append('track[artwork_data]', imageSource.stream, {
      filename: imageSource.filename,
      contentType: imageSource.contentType,
      knownLength: imageSource.knownLength,
    });
    const response = await axios.put(`${SOUNDCLOUD_API_BASE}/tracks/${encodeTrackIdentifier(trackId)}`, form, {
      headers: {
        ...authHeaders(accessToken),
        ...form.getHeaders(),
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 60_000,
      maxRedirects: 0,
    });
    assertSynchronousProviderMutationCompleted(response);
    return {
      trackIdentifier,
      ...(typeof response.data?.permalink_url === 'string' && response.data.permalink_url.trim().length > 0
        ? { permalinkUrl: response.data.permalink_url.trim() }
        : {}),
    };
  } else {
    const body: Record<string, unknown> = {};
    if (params.title != null) body.title = params.title;
    if (params.description != null) body.description = params.description;
    if (params.tags != null) body.tag_list = formatTagList(params.tags);
    const response = await axios.put(
      `${SOUNDCLOUD_API_BASE}/tracks/${encodeTrackIdentifier(trackId)}`,
      { track: body },
      {
        headers: {
          ...authHeaders(accessToken),
          'Content-Type': 'application/json',
        },
        timeout: 60_000,
        maxRedirects: 0,
      }
    );
    assertSynchronousProviderMutationCompleted(response);
    return {
      trackIdentifier,
      ...(typeof response.data?.permalink_url === 'string' && response.data.permalink_url.trim().length > 0
        ? { permalinkUrl: response.data.permalink_url.trim() }
        : {}),
    };
  }
}

/**
 * Delete a track by id.
 */
export async function deleteTrack(
  accessToken: string,
  trackId: string,
  options?: { onResponse?: (response: { status: number }) => void }
): Promise<void> {
  assertProviderMutationTransportAllowed('soundcloud');
  const response = await axios.delete(`${SOUNDCLOUD_API_BASE}/tracks/${encodeTrackIdentifier(trackId)}`, {
    headers: authHeaders(accessToken),
    timeout: 30_000,
    maxRedirects: 0,
  });
  assertSynchronousProviderMutationCompleted(response);
  options?.onResponse?.({ status: response.status });
}

/**
 * Re-export for callers that need to map SoundCloud API errors.
 */
export { AxiosError };
