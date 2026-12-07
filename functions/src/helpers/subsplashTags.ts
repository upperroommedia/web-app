export const buildSubsplashTags = (data: { speakers?: { name: string }[]; topics?: string[] }): string[] => [
  ...(data.speakers ?? []).map((speaker) => `speaker:${speaker.name.trim()}`),
  ...(data.topics ?? []).map((topic) => `topic:${topic.trim()}`),
];
