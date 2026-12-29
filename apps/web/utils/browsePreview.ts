// Never persist private rows or share them across sign-in / token changes.
// Only passive labels go into previews. Actions always need live data.
type Viewer = { uid: string; role?: string };
export type Preview = { id: string; label: string };
type Page = 'sermons' | 'series';
const pages = new WeakMap<Viewer, Partial<Record<Page, { at: number; scope: string; items: Preview[] }>>>();
const scope = (user: Viewer) => JSON.stringify([user.uid, user.role]);
export function rememberPage(user: Viewer | undefined, page: Page, items: Preview[]) {
  if (!user) return;
  const entry = pages.get(user) ?? {};
  entry[page] = {
    at: Date.now(),
    scope: scope(user),
    items: items.slice(0, 8).map(({ id, label }) => ({ id, label })),
  };
  pages.set(user, entry);
}
export function previewPage(user: Viewer | undefined, page: Page, hidden: string[] = []) {
  const entry = user && pages.get(user)?.[page];
  if (!user || !entry || entry.scope !== scope(user) || Date.now() - entry.at >= 30000) return [];
  return entry.items.filter((item) => !hidden.includes(item.id));
}
