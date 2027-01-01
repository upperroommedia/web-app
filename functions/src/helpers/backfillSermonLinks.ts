/**
 * One-time backfill: save the app link of sermons published before links were kept.
 *
 *   pnpm run backfill:sermon-links --out DIR                  dry run
 *   pnpm run backfill:sermon-links --out DIR --apply urm-app  write
 *
 * Writes only `sermonLinks` records, never a sermon, and only while Temporal owns publishing: until then a
 * client can still change which Subsplash item a sermon names. Subsplash is only read, and every link comes from an
 * item it returned during this run. Sermons that already have their link are skipped, so a rerun resumes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import {
  assertTemporalReleaseAdmission,
  TEMPORAL_RELEASE_CONTROL_PATH,
  type TemporalReleaseControl,
} from '@upperroom/orchestration/release-admission';
import { SERMON_LINKS, type SermonLink } from '@upperroom/shared/shared/subsplashShortLink';
import { sermonLink, sermonLinkRef, type SubsplashItem } from './sermonLinks';

const PROJECT = 'urm-app';
const APP_KEY = '9XTSHD';
const PAGE_SIZE = 200;
const MAX_PAGES = 500;
const LISTED = ['published', 'draft', 'scheduled'] as const;
const MAX_READ_FAILURES = 3;

/** Read-only access to Subsplash. */
export interface SubsplashReader {
  listPage(status: (typeof LISTED)[number], page: number): Promise<SubsplashItem[]>;
  /** Undefined when Subsplash does not have the item. Deleted items answer 404. */
  item(id: string): Promise<SubsplashItem | undefined>;
}
type Status = 'has_link' | 'ready' | 'written' | 'changed' | 'not_on_subsplash' | 'no_code' | 'failed';

const reasonOf = (error: unknown) =>
  String((error as Error)?.message ?? error)
    .replace(/https?:\/\/\S+/g, '[url]')
    .split('\n')[0]
    .slice(0, 160);
/** `unavailable` is how our sign-in reports that Subsplash's edge network is blocking us. */
const refused = (error: unknown) => {
  const { response, code } = (error ?? {}) as { response?: { status?: number }; code?: unknown };
  return [401, 403, 429].includes(response?.status ?? 0) || code === 'unavailable';
};
/** Nothing is written until every read is done, so stopping here is always safe. */
const stop = (error: unknown): never => {
  throw new Error(`Stopped reading Subsplash; nothing was written (${reasonOf(error)})`);
};

export async function backfillSermonLinks({
  firestore,
  subsplash,
  apply,
  out,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  log = console.log,
}: {
  firestore: Firestore;
  subsplash: SubsplashReader;
  /** Must be the project ID; anything else is refused before any read. */
  apply?: string;
  out: string;
  sleep?: (ms: number) => Promise<unknown>;
  log?: (message: string) => void;
}) {
  if (apply !== undefined && apply !== PROJECT) throw new Error(`--apply must be exactly ${PROJECT}`);
  const assertTemporalOwnsPublishing = async () => {
    const control = (await firestore.doc(TEMPORAL_RELEASE_CONTROL_PATH).get()).data() as
      | TemporalReleaseControl
      | undefined;
    // A pause for a release is fine; only ownership matters here.
    assertTemporalReleaseAdmission(control, 'publishing', { continuation: true });
  };
  if (apply) await assertTemporalOwnsPublishing();
  const [sermons, saved] = await Promise.all([
    firestore.collection('sermons').select('subsplashId').get(),
    firestore.collection(SERMON_LINKS).get(),
  ]);
  const linked = new Map(saved.docs.map((link) => [link.id, link.get('subsplashId')]));
  const published = sermons.docs.flatMap((sermon) => {
    const subsplashId = sermon.get('subsplashId');
    return typeof subsplashId === 'string' && subsplashId ? [{ sermonId: sermon.id, subsplashId }] : [];
  });
  const wanted = new Set(
    published.filter((row) => linked.get(row.sermonId) !== row.subsplashId).map((row) => row.subsplashId)
  );
  const links = new Map<string, SermonLink>();
  const problems = new Map<string, { status: Status; reason?: string }>();

  for (const status of LISTED) {
    const seen = new Set<string>();
    for (let page = 1; links.size < wanted.size; page++) {
      // A failed listing stops the run: reading every sermon on its own would be far more requests.
      const items = await subsplash.listPage(status, page).catch(stop);
      const before = seen.size;
      for (const item of items) {
        seen.add(item.id);
        const link = item.app_key === APP_KEY && wanted.has(item.id) && sermonLink(item);
        if (link) links.set(item.id, link);
      }
      await sleep(1000);
      if (items.length < PAGE_SIZE) break;
      if (seen.size === before || page >= MAX_PAGES) throw new Error('Subsplash pagination did not advance');
      if (page % 10 === 0) log(`${seen.size} ${status} Subsplash items listed`);
    }
  }
  let failures = 0;
  for (const id of [...wanted].filter((id) => !links.has(id))) {
    try {
      const item = await subsplash.item(id);
      const link = item && sermonLink(item);
      if (item?.id !== id || item.app_key !== APP_KEY || item.deleted_at)
        problems.set(id, { status: 'not_on_subsplash' });
      else if (link) links.set(id, link);
      else problems.set(id, { status: 'no_code' });
      failures = 0;
    } catch (error) {
      if (refused(error) || ++failures === MAX_READ_FAILURES) stop(error);
      problems.set(id, { status: 'failed', reason: reasonOf(error) });
    }
    await sleep(1000);
  }

  const save = (sermonId: string, link: SermonLink) =>
    firestore.runTransaction(async (tx): Promise<Status> => {
      const sermon = await tx.get(firestore.doc(`sermons/${sermonId}`));
      if (sermon.get('subsplashId') !== link.subsplashId) return 'changed';
      tx.set(sermonLinkRef(firestore, sermonId), link);
      return 'written';
    });
  // Reading Subsplash takes minutes, so check again before the first write.
  if (apply) await assertTemporalOwnsPublishing();
  const status: Partial<Record<Status, number>> = {};
  const lines: string[] = [];
  for (const { sermonId, subsplashId } of published) {
    const link = links.get(subsplashId);
    let result: { status: Status; reason?: string };
    if (linked.get(sermonId) === subsplashId) result = { status: 'has_link' };
    else if (!link) result = problems.get(subsplashId)!;
    else result = { status: apply ? await save(sermonId, link) : 'ready' };
    status[result.status] = (status[result.status] ?? 0) + 1;
    lines.push(JSON.stringify({ sermonId, subsplashId, shortCode: link?.shortCode, ...result }));
    if (result.status === 'written' && status.written! % 500 === 0) log(`${status.written} links saved`);
  }
  mkdirSync(out, { recursive: true });
  const mode = apply ? 'apply' : 'dry run';
  const resultFile = join(out, `sermon-links-${mode.replace(' ', '-')}-${Date.now()}.jsonl`);
  writeFileSync(resultFile, lines.join('\n') + '\n', { flag: 'wx' });
  return { mode, sermons: sermons.size, withSubsplashId: published.length, status, resultFile };
}

/** The same credentials and headers as the deployed functions. GET requests only. */
export async function liveSubsplash(): Promise<SubsplashReader> {
  const { authenticateSubsplashInMemory, createAxiosConfig } = await import('../subsplashUtils');
  const { default: axios } = await import('../providerSandbox/http');
  const read = async (path: string) => {
    const url = `https://core.subsplash.com/media/v1/media-items${path}`;
    const config = createAxiosConfig(url, await authenticateSubsplashInMemory(), 'GET');
    // No retries: a refusal must stop the run, and a rerun is safe.
    return (await axios({ ...config, ...{ skipSubsplashEdgeRetry: true } })).data;
  };
  return {
    listPage: async (status, page) =>
      (
        await read(
          `?filter[app_key]=${APP_KEY}&filter[status]=${status}&filter[unlisted]=include&page[size]=${PAGE_SIZE}&page[number]=${page}`
        )
      )._embedded?.['media-items'] ?? [],
    item: (id) =>
      read(`/${encodeURIComponent(id)}`).catch((error) => {
        if ([404, 410].includes(error.response?.status)) return undefined;
        throw error;
      }),
  };
}

async function main() {
  const { parseArgs } = await import('node:util');
  const { values } = parseArgs({ options: { apply: { type: 'string' }, out: { type: 'string' } } });
  if (!values.out) throw new Error('Pass --out with a folder for the per-sermon result file');
  // Shared helpers choose their project from the environment when they load.
  for (const key of [
    'FIREBASE_PROJECT_ID',
    'GCLOUD_PROJECT',
    'GOOGLE_CLOUD_PROJECT',
    'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  ])
    process.env[key] = PROJECT;
  delete process.env.FIREBASE_CONFIG;
  const { default: firebaseAdmin } = await import('@upperroom/shared/firebase/firebaseAdmin');
  const { deleteApp } = await import('firebase-admin/app');
  const app = firebaseAdmin.app();
  try {
    if (app.options.projectId !== PROJECT) throw new Error('Firebase opened a different project');
    const summary = await backfillSermonLinks({
      firestore: firebaseAdmin.firestore(),
      subsplash: await liveSubsplash(),
      apply: values.apply,
      out: resolve(process.env.INIT_CWD ?? process.cwd(), values.out),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.status.failed) process.exitCode = 1;
  } finally {
    await deleteApp(app);
  }
}
if (require.main === module)
  main().catch((error) => {
    console.error(reasonOf(error));
    process.exitCode = 1;
  });
