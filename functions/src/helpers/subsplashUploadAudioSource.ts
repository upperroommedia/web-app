import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { readPublishingAudioUrl } from '../storageDownloadUrl';

export type UploadAudioSource = { bucket: string; path: string; generation: string };

export function exactUploadAudioSource(value: unknown): value is UploadAudioSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Partial<UploadAudioSource>;
  return (
    typeof source.bucket === 'string' &&
    !!source.bucket &&
    typeof source.path === 'string' &&
    source.path.length > 0 &&
    source.path.length <= 1024 &&
    !source.path.split('/').some((part) => !part || part === '.' || part === '..') &&
    typeof source.generation === 'string' &&
    /^[1-9][0-9]{0,29}$/.test(source.generation)
  );
}

export function sameUploadAudioSource(left: unknown, right: unknown): boolean {
  return (
    exactUploadAudioSource(left) &&
    exactUploadAudioSource(right) &&
    left.bucket === right.bucket &&
    left.path === right.path &&
    left.generation === right.generation
  );
}

/** Only sign the authorized sermon's own, generation-pinned canonical final object.
 * External inputs remain usable by the legacy callable but cannot establish cross-cutover proof. */
export async function pinnedLegacyUploadAudio(
  sermonId: string,
  input: string
): Promise<{ url: string; source: UploadAudioSource } | undefined> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return;
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !['storage.googleapis.com', 'firebasestorage.googleapis.com'].includes(url.hostname)
  )
    return;
  const bucket = firebaseAdmin.storage().bucket();
  const pieces =
    url.hostname === 'storage.googleapis.com'
      ? /^\/([^/]+)\/(.+)$/.exec(url.pathname)
      : /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
  if (!pieces || decodeURIComponent(pieces[1]) !== bucket.name) return;
  const path = decodeURIComponent(pieces[2]);
  const sermon = await firebaseAdmin.firestore().collection('sermons').doc(sermonId).get();
  if (sermon.get('audioArtifacts.finalPath') !== path) return;
  const generation: unknown = sermon.get('audioArtifacts.finalGeneration');
  const source = { bucket: bucket.name, path, generation };
  if (!exactUploadAudioSource(source)) return;
  const requested = url.searchParams.getAll('generation');
  if (requested.length && (requested.length !== 1 || requested[0] !== source.generation))
    throw new Error('PUBLISHING_ALLOCATION_SOURCE_CHANGED');
  return { source, url: await readPublishingAudioUrl(bucket.file(path), source.generation) };
}
