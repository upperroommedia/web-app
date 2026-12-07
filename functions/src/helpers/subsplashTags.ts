import { HttpsError } from 'firebase-functions/v2/https';
import { getSubsplashMediaItemDetails } from './subsplashMediaItems';

interface TagInput {
  speakers?: { name: string }[];
  topics?: string[];
}

export function buildSubsplashTags({ speakers, topics }: TagInput): string[] {
  if ((speakers?.length ?? 0) > 3 || (topics?.length ?? 0) > 10)
    throw new HttpsError('invalid-argument', 'Subsplash allows up to 3 speakers and 10 topics.');
  const category = (prefix: string, values: string[]) =>
    values.map((value) => {
      if (typeof value !== 'string' || !value.trim())
        throw new HttpsError('invalid-argument', 'Subsplash tag names must contain text.');
      return prefix + ':' + value.trim();
    });
  return [
    ...new Set([
      ...category(
        'speaker',
        (speakers ?? []).map((s) => s?.name)
      ),
      ...category('topic', topics ?? []),
    ]),
  ];
}

export async function readSubsplashTaggedMedia(id: string, token: string) {
  const item = await getSubsplashMediaItemDetails(id, token);
  if (
    item?.id !== id ||
    (item.tags !== undefined && (!Array.isArray(item.tags) || !item.tags.every((t) => typeof t === 'string')))
  )
    throw new Error('Subsplash returned invalid media item tags.');
  return item;
}

export async function readSubsplashTags(id: string, token: string): Promise<string[]> {
  return [...new Set((await readSubsplashTaggedMedia(id, token)).tags ?? [])];
}

export function replaceSuppliedTagCategories(existing: string[], input: TagInput): string[] {
  const keep = existing
    .filter(
      (tag) =>
        !(input.speakers !== undefined && tag.startsWith('speaker:')) &&
        !(input.topics !== undefined && tag.startsWith('topic:'))
    )
    .sort();
  return [...new Set([...keep, ...buildSubsplashTags(input)])];
}

export function sameSubsplashTags(left: string[], right: string[]): boolean {
  const distinct = new Set(left);
  return distinct.size === new Set(right).size && right.every((tag) => distinct.has(tag));
}

export async function verifySubsplashTags(id: string, token: string, expected: string[], priorOwnedTags?: string[]) {
  // Each GET uses the provider client's Cache-Control: no-cache header.
  for (const delay of [0, 250, 750]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const item = await readSubsplashTaggedMedia(id, token);
    const stored = item.tags ?? [];
    // A later selection may retain independently added tags, but must first see the
    // entire frozen baseline and none of the owned tags the previous PATCH removed.
    const additions = priorOwnedTags ? stored.filter((tag) => !priorOwnedTags.includes(tag)) : [];
    if (sameSubsplashTags(stored, [...expected, ...additions])) return item;
  }
  throw new HttpsError('failed-precondition', 'Subsplash did not persist the expected media item tags.', {
    code: 'SUBSPLASH_TAGS_NOT_YET_VISIBLE',
  });
}

/** A new tagged allocation needs a verified checkpoint. Existing media with no outstanding tag work
 * keeps its admitted identity. Once that allocation completed, later metadata edits own the
 * current selection. A job that allocated the item still has to prove its own selection. */
export function uploadTagVerification(
  checkpoint: Record<string, unknown> | undefined,
  mediaId: string,
  admittedId: unknown,
  desired: string[]
): 'none' | 'verified' | 'pending' {
  if (!checkpoint || (checkpoint.state === 'retired' && checkpoint.mediaItemId !== mediaId))
    return desired.length && admittedId !== mediaId ? 'pending' : 'none';
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((v) => typeof v === 'string');
  const original = checkpoint.desiredTags;
  const observed = checkpoint.verifiedTags;
  return checkpoint.durable === true &&
    checkpoint.mediaItemId === mediaId &&
    checkpoint.state === 'verified' &&
    strings(original) &&
    (admittedId === mediaId || sameSubsplashTags(original, desired)) &&
    strings(checkpoint.requestedTags) &&
    sameSubsplashTags(checkpoint.requestedTags, original) &&
    strings(observed) &&
    original.every((tag) => observed.includes(tag))
    ? 'verified'
    : 'pending';
}
