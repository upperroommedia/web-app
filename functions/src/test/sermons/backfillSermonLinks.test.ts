import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AxiosAdapter } from 'axios';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import axios from '../../providerSandbox/http';
import { backfillSermonLinks, liveSubsplash, type SubsplashReader } from '../../helpers/backfillSermonLinks';

jest.mock('../../subsplashUtils', () => ({
  ...jest.requireActual('../../subsplashUtils'),
  authenticateSubsplashInMemory: async () => 'token',
}));

const firestore = firebaseAdmin.firestore();
const app_key = '9XTSHD';
const adapter = axios.defaults.adapter;
let out: string;
let subsplash: jest.Mocked<SubsplashReader>;

const run = (options: Partial<Parameters<typeof backfillSermonLinks>[0]> = {}) =>
  backfillSermonLinks({ firestore, subsplash, out, sleep: async () => undefined, log: () => undefined, ...options });
const apply = (options: Parameters<typeof run>[0] = {}) => run({ apply: 'urm-app', ...options });
const sermon = (id: string, subsplashId = `media-${id}`) =>
  firestore.doc(`sermons/${id}`).set({ title: `Title of ${id}`, subsplashId, editedAtMillis: 7 });
const link = async (id: string) => (await firestore.doc(`sermonLinks/${id}`).get()).data();
const stored = async (name: string) =>
  JSON.stringify((await firestore.collection(name).get()).docs.map((doc) => [doc.id, doc.updateTime, doc.data()]));
const refusal = (status: number) => Object.assign(new Error(`status code ${status}`), { response: { status } });
const control = firestore.doc('_control/temporalRelease');
const ownedBy = (owner: string, admission = 'open') =>
  control.set({ schemaVersion: 1, revision: 1, admission, domains: { publishing: { owner, admission } } });
const clear = async () => {
  await control.delete();
  for (const name of ['sermons', 'sermonLinks'])
    await Promise.all((await firestore.collection(name).listDocuments()).map((document) => document.delete()));
};

beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), 'sermon-links-'));
  await clear();
  subsplash = {
    listPage: jest.fn(async (status, page) =>
      status === 'published' && page === 1
        ? [
            { id: 'media-listed', app_key, short_code: 'lst1234' },
            { id: 'media-stale', app_key, short_code: 'new1234' },
            { id: 'media-foreign', app_key: 'OTHER', short_code: 'for1234' },
          ]
        : []
    ),
    item: jest.fn(async (id) => {
      if (id === 'media-single') return { id, app_key, short_code: 'sgl1234' };
      if (id === 'media-foreign') return { id, app_key: 'OTHER', short_code: 'for1234' };
      if (id === 'media-malformed') return { id, app_key, short_code: '../evil' };
      return undefined;
    }),
  };
  await Promise.all([
    ownedBy('temporal'),
    ...['listed', 'single', 'stale', 'foreign', 'malformed', 'gone', 'done'].map((id) => sermon(id)),
    firestore.doc('sermons/unpublished').set({ title: 'Never published' }),
    firestore.doc('sermonLinks/done').set({ subsplashId: 'media-done', shortCode: 'don1234' }),
    firestore.doc('sermonLinks/stale').set({ subsplashId: 'earlier-media', shortCode: 'old1234' }),
  ]);
});
afterEach(async () => {
  axios.defaults.adapter = adapter;
  await rm(out, { recursive: true, force: true });
  await clear();
});

describe('saving app links for existing sermons', () => {
  it('writes nothing in a dry run, or unless the project is repeated exactly', async () => {
    const before = [await stored('sermons'), await stored('sermonLinks')];
    const summary = await run();
    expect(summary).toMatchObject({
      mode: 'dry run',
      sermons: 8,
      withSubsplashId: 7,
      status: { has_link: 1, ready: 3, not_on_subsplash: 2, no_code: 1 },
    });
    const rows = (await readFile(summary.resultFile, 'utf8')).trim().split('\n');
    expect(rows).toHaveLength(7);
    expect(rows.map((row) => JSON.parse(row))).toContainEqual({
      sermonId: 'listed',
      subsplashId: 'media-listed',
      shortCode: 'lst1234',
      status: 'ready',
    });
    await expect(run({ apply: 'yes' })).rejects.toThrow('exactly urm-app');
    expect([await stored('sermons'), await stored('sermonLinks')]).toEqual(before);
  });

  it('writes only links, replaces one of an earlier item, and finds nothing left to do on a second run', async () => {
    const sermons = await stored('sermons');
    expect((await apply()).status).toEqual({ has_link: 1, written: 3, not_on_subsplash: 2, no_code: 1 });
    expect(await stored('sermons')).toBe(sermons);
    expect(await Promise.all(['listed', 'single', 'stale', 'done'].map(link))).toEqual([
      { subsplashId: 'media-listed', shortCode: 'lst1234' },
      { subsplashId: 'media-single', shortCode: 'sgl1234' },
      { subsplashId: 'media-stale', shortCode: 'new1234' },
      { subsplashId: 'media-done', shortCode: 'don1234' },
    ]);
    for (const id of ['foreign', 'malformed', 'gone', 'unpublished']) expect(await link(id)).toBeUndefined();
    const links = await stored('sermonLinks');
    expect((await apply()).status).toEqual({ has_link: 4, not_on_subsplash: 2, no_code: 1 });
    expect(await stored('sermonLinks')).toBe(links);
  });

  it.each([
    ['the old system owns publishing', () => ownedBy('legacy')],
    ['ownership is unknown', () => control.delete()],
  ])('refuses to write, before reading Subsplash, while %s', async (_name, prepare) => {
    await prepare();
    const before = await stored('sermonLinks');
    await expect(apply()).rejects.toThrow('not owned by the active Temporal release');
    expect(subsplash.listPage).not.toHaveBeenCalled();
    expect(await stored('sermonLinks')).toBe(before);
    expect((await run()).status).toMatchObject({ ready: 3 });
  });

  it('refuses to write when ownership changes while Subsplash is being read', async () => {
    subsplash.item.mockImplementation(async () => void (await ownedBy('legacy')));
    const before = await stored('sermonLinks');
    await expect(apply()).rejects.toThrow('not owned by the active Temporal release');
    expect(await stored('sermonLinks')).toBe(before);
  });

  it('can write while new tasks are paused for a release', async () => {
    await ownedBy('temporal', 'paused');
    expect((await apply()).status).toMatchObject({ written: 3 });
  });

  it('never saves a link for a sermon whose Subsplash item changed after it was looked up', async () => {
    subsplash.item.mockImplementation(async (id) => {
      if (id !== 'media-single') return undefined;
      await sermon('listed', 'replacement');
      await firestore.doc('sermons/stale').delete();
      return { id, app_key, short_code: 'sgl1234' };
    });
    expect((await apply()).status).toMatchObject({ changed: 2, written: 1 });
    expect(await link('listed')).toBeUndefined();
    expect(await link('stale')).toMatchObject({ subsplashId: 'earlier-media' });
  });

  it('does not trust an item that Subsplash still returns after deleting it', async () => {
    const deleted = { id: 'media-listed', app_key, short_code: 'lst1234', deleted_at: '2026-12-31T00:00:00Z' };
    subsplash.listPage.mockImplementation(async (_status, page) => (page === 1 ? [deleted] : []));
    subsplash.item.mockImplementation(async (id) => (id === deleted.id ? deleted : undefined));
    expect((await apply()).status).toEqual({ has_link: 1, not_on_subsplash: 6 });
  });

  it('lists every page of a large library', async () => {
    subsplash.listPage.mockImplementation(async (status, page) => {
      if (status !== 'published' || page > 120) return [];
      const items = Array.from({ length: 200 }, (_, index) => ({ id: `other-${page}-${index}`, app_key }));
      return page === 120 ? [{ id: 'media-listed', app_key, short_code: 'lst1234' }, ...items.slice(1)] : items;
    });
    expect((await run()).status).toMatchObject({ ready: 2 });
  });

  it('stops at once when the listing fails, without reading every sermon instead', async () => {
    subsplash.listPage.mockRejectedValue(refusal(500));
    await expect(apply()).rejects.toThrow('nothing was written');
    expect(subsplash.listPage).toHaveBeenCalledTimes(1);
    expect(subsplash.item).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, number]>([
    ['401', refusal(401), 1],
    ['403', refusal(403), 1],
    ['429', refusal(429), 1],
    ['a blocked sign-in', Object.assign(new Error('blocked'), { code: 'unavailable' }), 1],
    ['repeated server errors', refusal(500), 3],
  ])('stops before writing when single reads meet %s', async (_name, error, reads) => {
    subsplash.item.mockRejectedValue(error);
    await expect(apply()).rejects.toThrow('nothing was written');
    expect(subsplash.item).toHaveBeenCalledTimes(reads);
    expect(await link('listed')).toBeUndefined();
  });

  it('reports a single failed read without its address and continues', async () => {
    subsplash.item.mockImplementationOnce(async () => {
      throw new Error('timeout https://core.subsplash.com/secret?token=abc');
    });
    const summary = await run();
    expect(summary.status.failed).toBe(1);
    expect(await readFile(summary.resultFile, 'utf8')).not.toContain('token');
  });

  describe('with the real request code', () => {
    const answerItemsWith = (status: number, data: unknown) => {
      const requests: string[] = [];
      axios.defaults.adapter = (async (config) => {
        requests.push(config.method!.toUpperCase());
        const listing = config.url!.includes('?');
        const response = {
          status: listing ? 200 : status,
          data: listing ? { _embedded: { 'media-items': [] } } : data,
          statusText: '',
          headers: {},
          config,
        };
        if (response.status < 400) return response;
        throw Object.assign(refusal(status), { isAxiosError: true, config, response });
      }) as AxiosAdapter;
      return requests;
    };
    it('sends a request blocked by the edge network once, and stops', async () => {
      const requests = answerItemsWith(403, '<!DOCTYPE html><html>Request blocked</html>');
      await expect(apply({ subsplash: await liveSubsplash() })).rejects.toThrow('nothing was written');
      // Three empty listings, then one refused read.
      expect(requests).toEqual(['GET', 'GET', 'GET', 'GET']);
    });
    it('treats a deleted item, which answers 404, as not on Subsplash', async () => {
      answerItemsWith(404, {});
      expect((await run({ subsplash: await liveSubsplash() })).status).toEqual({ has_link: 1, not_on_subsplash: 6 });
    });
  });
});
