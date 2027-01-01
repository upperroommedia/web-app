const SHORT_CODE = /^[a-z0-9]{4,16}$/i;

/** Firestore collection with one record per sermon ID, written only by the server. */
export const SERMON_LINKS = 'sermonLinks';

/** The public page of a Subsplash item. It belongs to a sermon only while the sermon has the same `subsplashId`. */
export interface SermonLink {
  subsplashId: string;
  shortCode: string;
}

/** Returns a Subsplash short code that is safe to store and link to, or undefined for anything else. */
export function parseSubsplashShortCode(value: unknown): string | undefined {
  return typeof value === 'string' && SHORT_CODE.test(value) ? value : undefined;
}

/** Public page of a Subsplash item; phones with the Upper Room app open it there. */
export function subsplashShortLink(shortCode: unknown): string | undefined {
  const code = parseSubsplashShortCode(shortCode);
  return code && `https://subspla.sh/${code}`;
}
