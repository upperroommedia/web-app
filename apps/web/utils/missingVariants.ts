// Ask for a missing variant once, not on every card, visit or reload. Expire the
// memory so a tab left open notices when the image variant batch has filled it in.
const KEY = 'urm:missing-image-variants:v1';
const LIFETIME = 60 * 60 * 1000;
let misses: Map<string, number> | undefined;

function load() {
  if (misses) return misses;
  try {
    misses = new Map(JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as [string, number][]);
  } catch {
    misses = new Map(); // Private mode keeps this page's memory only.
  }
  return misses;
}
export const isVariantMissing = (key: string) => (load().get(key) ?? 0) > Date.now();
export function rememberMissingVariant(key: string) {
  load().set(key, Date.now() + LIFETIME);
  try {
    sessionStorage.setItem(KEY, JSON.stringify([...load()]));
  } catch {
    /* Optional persistence. */
  }
}
export const forgetMissingVariants = () => {
  misses = undefined;
};
