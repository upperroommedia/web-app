import { getSubsplashMediaItemDetails, type SubsplashMediaItemDetails } from './subsplashMediaItems';

export const buildSubsplashTags = (data: { speakers?: { name: string }[]; topics?: string[] }): string[] => [
  ...(data.speakers ?? []).map((speaker) => `speaker:${speaker.name.trim()}`),
  ...(data.topics ?? []).map((topic) => `topic:${topic.trim()}`),
];

export const hasSameSubsplashTags = (actual: string[] | undefined, expected: string[]): boolean => {
  const actualTags = new Set(actual);
  const expectedTags = new Set(expected);
  return actualTags.size === expectedTags.size && [...expectedTags].every((tag) => actualTags.has(tag));
};

export const readVerifiedSubsplashTags = async (
  mediaItemId: string,
  token: string,
  expectedTags: string[]
): Promise<SubsplashMediaItemDetails> => {
  // Read independently of the PATCH response. Allow a stale read to settle without repeating the write.
  for (const delayMs of [0, 250, 750]) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const item = await getSubsplashMediaItemDetails(mediaItemId, token);
    if (item.id === mediaItemId && hasSameSubsplashTags(item.tags, expectedTags)) return item;
  }
  throw new Error(`Subsplash did not persist the expected tags for media item ${mediaItemId}.`);
};
