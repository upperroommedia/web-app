/**
 * One-time batch: store smaller copies of every existing public image.
 *
 *   pnpm run batch:image-variants --project urm-app --out DIR                  dry run
 *   pnpm run batch:image-variants --project urm-app --out DIR --apply urm-app  write
 *
 * Writes only under image-variants/v1/ in the project's images bucket and never
 * overwrites. Originals and Firestore are only read. Finished images are found
 * by listing the bucket, so an interrupted run resumes and a rerun picks up
 * whatever arrived since.
 */
import { createWriteStream, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Bucket, FileMetadata } from '@google-cloud/storage';
import type { Firestore } from 'firebase-admin/firestore';
import {
  IMAGE_VARIANT_CACHE_CONTROL,
  IMAGE_VARIANT_ROOT,
  IMAGE_VARIANT_WIDTHS,
  imageVariantPath,
  imageVariantTarget,
  imageVariantUrl,
  isSubsplashImage,
  publicImageSource,
} from '@upperroom/shared/shared/imageVariants';
import { MAX_IMAGE_BYTES, publishImageVariants, renderImageVariants, storeImageVariants } from '../imageVariants';

const PROJECTS = ['urm-app', 'urm-app-staging'];
const RULES_ENDPOINT = 'https://firebasestorage.googleapis.com';
// Safe only here: a 177-megapixel banner peaks near 210 MB. Deployed code keeps 40.
const MAX_PIXELS = 250_000_000;

export interface BatchRow {
  imageId: string;
  stamp: number;
  source: 'storage' | 'subsplash';
  /** The canonical record itself, or only a copy of it embedded in another document. */
  record: 'canonical' | 'embedded';
  status: 'complete' | 'convertible' | 'created' | 'replaced' | 'missing' | 'unsupported' | 'failed';
  reason?: string;
  sourceBytes?: number;
  variantBytes?: number;
}
export interface BatchSummary {
  project: string;
  mode: 'dry run' | 'apply';
  imageDocuments: number;
  notEligible: Record<string, number>;
  subsplashLinkedCopies: { copies: number; images: number; withOriginalInOurBucket: number };
  versions: number;
  status: Record<string, number>;
  needsAttention: BatchRow[];
  sourceBytes: number;
  variantBytes: number;
  objectsToWrite: number;
  estimatedCostUsd?: { once: number; perMonth: number };
  verified?: { versions: number; incomplete: string[]; unreadable: string[]; originalsChanged: number };
  resultFile: string;
}

const add = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};
const reasonOf = (error: unknown) =>
  String((error as Error)?.message ?? error)
    .replace(/https?:\/\/\S+/g, '[url]')
    .split('\n')[0]
    .slice(0, 160);

async function eachLimit<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    })
  );
}

/** Subsplash's public CDN only: no redirects, no credentials, bounded size and type. */
export async function readSubsplashImage(link: string, get: typeof fetch = fetch): Promise<Buffer> {
  if (!isSubsplashImage(link)) throw new Error('Not a Subsplash CDN image');
  const response = await get(link, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200 || !/^image\/(jpeg|png|webp)$/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error(`Subsplash returned ${response.status} ${response.headers.get('content-type')}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new Error('larger than 25 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function listObjects(bucket: Bucket, prefix: string): Promise<Map<string, FileMetadata>> {
  const [files] = await bucket.getFiles({ prefix });
  return new Map(files.map((file) => [file.name, file.metadata]));
}

export async function runImageVariantBatch({
  firestore,
  bucket,
  project,
  apply,
  out,
  concurrency = 6,
  endpoint = RULES_ENDPOINT,
  get = fetch,
  log = console.log,
}: {
  firestore: Firestore;
  bucket: Bucket;
  project: string;
  /** Must repeat the project ID exactly; anything else is refused before any read. */
  apply?: string;
  out: string;
  concurrency?: number;
  endpoint?: string;
  get?: typeof fetch;
  log?: (message: string) => void;
}): Promise<BatchSummary> {
  if (!PROJECTS.includes(project)) throw new Error('Unknown project');
  if (apply !== undefined && apply !== project) throw new Error('--apply must repeat the exact project ID');
  if (bucket.name !== project + '-images') throw new Error('Unexpected bucket');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('Use 1 to 16 at a time');
  const anonymous = (path: string, method = 'GET') =>
    get(imageVariantUrl(bucket.name, path).replace(RULES_ENDPOINT, endpoint), { method, credentials: 'omit' });

  // The deployed rules, not this file, decide what is public. Check them first.
  const [secret, open] = await Promise.all([
    anonymous('durable-image-sources/variant-batch-probe/none/source'),
    anonymous(IMAGE_VARIANT_ROOT + 'variant-batch-probe'),
  ]);
  if (secret.status !== 403 || open.status !== 404)
    throw new Error(`Deployed storage rules are not as expected (private ${secret.status}, variants ${open.status})`);

  const [images, originals, stored] = await Promise.all([
    firestore.collection('images').select('downloadLink', 'dateAddedMillis').get(),
    listObjects(bucket, 'speaker-images/'),
    listObjects(bucket, IMAGE_VARIANT_ROOT),
  ]);
  const canonical = new Map(images.docs.map((image) => [image.id, image.data()]));
  const notEligible: Record<string, number> = {};
  const versions = new Map<string, Pick<BatchRow, 'imageId' | 'stamp' | 'record'>>();
  const want = (record: BatchRow['record'], image: Record<string, unknown>) => {
    const target = imageVariantTarget(image, bucket.name);
    if (!target) return add(notEligible, `${record}: private, third-party or no usable date`);
    if (target.bucket !== bucket.name) return add(notEligible, `${record}: stored by the other project`);
    if (!canonical.has(target.imageId)) return add(notEligible, `${record}: no images document`);
    const key = target.imageId + '/' + target.stamp;
    if (!versions.has(key)) versions.set(key, { imageId: target.imageId, stamp: target.stamp, record });
  };
  for (const [id, image] of canonical) want('canonical', { ...image, id });
  // Copies normally carry the canonical date. Some list covers were stamped again on import.
  const subsplash = { copies: 0, ids: new Set<string>() };
  for (const collection of ['series', 'lists', 'sermons', 'speakers', 'topics']) {
    const documents = await firestore.collection(collection).select('images', 'seriesImage').get();
    for (const document of documents.docs) {
      const { images: copies, seriesImage } = document.data();
      for (const copy of [...(Array.isArray(copies) ? copies : []), seriesImage]) {
        if (!copy || typeof copy !== 'object' || !copy.downloadLink) continue;
        if (isSubsplashImage(copy.downloadLink)) {
          subsplash.copies++;
          subsplash.ids.add(copy.id);
        }
        want('embedded', copy);
      }
    }
  }

  mkdirSync(out, { recursive: true });
  const resultFile = join(out, `${project}-${apply ? 'apply' : 'dry-run'}-${Date.now()}.jsonl`);
  const results = createWriteStream(resultFile, { flags: 'wx' });
  const rows: BatchRow[] = [];
  const finish = (row: BatchRow) => {
    rows.push(row);
    results.write(JSON.stringify(row) + '\n');
    if (rows.length % 250 === 0) log(`${rows.length} of ${versions.size} image versions checked`);
  };
  let sourceBytes = 0;
  let objectsToWrite = 0;

  await eachLimit([...versions.values()], concurrency, async (version) => {
    const { imageId, stamp } = version;
    const link = canonical.get(imageId)!.downloadLink as string;
    const file = publicImageSource(link);
    const base = { ...version, source: file ? ('storage' as const) : ('subsplash' as const) };
    const original = file && originals.get(file.path);
    const size = Number(original?.size ?? 0);
    try {
      if (file && file.bucket !== bucket.name)
        return finish({ ...base, status: 'unsupported', reason: 'other bucket' });
      if (!file && !isSubsplashImage(link))
        return finish({ ...base, status: 'unsupported', reason: 'original is private or third-party' });
      if (file && !original) return finish({ ...base, status: 'missing', reason: 'original not in Storage' });
      if (original && !(Date.parse(String(original.timeCreated)) <= stamp))
        return finish({ ...base, status: 'replaced', reason: 'original re-uploaded after this record was dated' });
      const missing = IMAGE_VARIANT_WIDTHS.filter((width) => !stored.has(imageVariantPath(imageId, stamp, width)));
      if (!missing.length) return finish({ ...base, status: 'complete', sourceBytes: size });
      if (size > MAX_IMAGE_BYTES) return finish({ ...base, status: 'unsupported', reason: 'larger than 25 MB' });

      if (file && apply) {
        const done = await publishImageVariants({ bucket, imageId, path: file.path, stamp, maxPixels: MAX_PIXELS });
        const status = done.result === 'exists' ? 'complete' : done.result === 'private' ? 'unsupported' : done.result;
        if (status === 'created') {
          sourceBytes += size;
          objectsToWrite += missing.length;
        }
        return finish({ ...base, status, reason: done.reason, sourceBytes: size, variantBytes: done.bytes });
      }
      const bytes = file
        ? (await bucket.file(file.path, { generation: String(original!.generation) }).download())[0]
        : await readSubsplashImage(link, get);
      let rendered: Map<number, Buffer>;
      try {
        rendered = await renderImageVariants(bytes, missing, MAX_PIXELS);
      } catch (error) {
        return finish({ ...base, status: 'unsupported', reason: reasonOf(error), sourceBytes: bytes.length });
      }
      if (apply) await storeImageVariants(bucket, imageId, stamp, rendered, 'subsplash');
      sourceBytes += bytes.length;
      objectsToWrite += missing.length;
      finish({
        ...base,
        status: apply ? 'created' : 'convertible',
        sourceBytes: bytes.length,
        variantBytes: [...rendered.values()].reduce((total, item) => total + item.length, 0),
      });
    } catch (error) {
      finish({ ...base, status: 'failed', reason: reasonOf(error) });
    }
  });
  await new Promise<void>((done, reject) => results.end((error?: Error | null) => (error ? reject(error) : done())));

  const status: Record<string, number> = {};
  for (const row of rows) add(status, `${row.status} (${row.record}, ${row.source})`);
  const variantBytes = rows.reduce((total, row) => total + (row.variantBytes ?? 0), 0);
  const gigabyte = 1024 ** 3;
  const summary: BatchSummary = {
    project,
    mode: apply ? 'apply' : 'dry run',
    imageDocuments: canonical.size,
    notEligible,
    subsplashLinkedCopies: {
      copies: subsplash.copies,
      images: subsplash.ids.size,
      withOriginalInOurBucket: [...subsplash.ids].filter((id) => publicImageSource(canonical.get(id)?.downloadLink))
        .length,
    },
    versions: versions.size,
    status,
    needsAttention: rows.filter((row) => !['complete', 'convertible', 'created'].includes(row.status)),
    sourceBytes,
    variantBytes,
    objectsToWrite,
    // Published US multi-region prices: $0.01 per 1,000 writes, $0.12/GB downloaded, $0.026/GB-month stored.
    estimatedCostUsd: {
      once: Number(((objectsToWrite / 1000) * 0.01 + (sourceBytes / gigabyte) * 0.12).toFixed(2)),
      perMonth: Number(((variantBytes / gigabyte) * 0.026).toFixed(4)),
    },
    resultFile,
  };

  if (apply) {
    const [after, originalsAfter] = await Promise.all([
      listObjects(bucket, IMAGE_VARIANT_ROOT),
      listObjects(bucket, 'speaker-images/'),
    ]);
    const incomplete: string[] = [];
    const unreadable: string[] = [];
    const eligible = rows.filter((row) => ['complete', 'created'].includes(row.status));
    await eachLimit(eligible, 20, async (row) => {
      for (const width of IMAGE_VARIANT_WIDTHS) {
        const path = imageVariantPath(row.imageId, row.stamp, width);
        const object = after.get(path);
        if (
          !object ||
          !Number(object.size) ||
          object.contentType !== 'image/webp' ||
          object.cacheControl !== IMAGE_VARIANT_CACHE_CONTROL
        )
          incomplete.push(path);
        else if ((await anonymous(path, 'HEAD').catch(() => undefined))?.status !== 200) unreadable.push(path);
      }
    });
    summary.verified = {
      versions: eligible.length,
      incomplete,
      unreadable,
      originalsChanged: [...originals].filter(([name, before]) => {
        const now = originalsAfter.get(name);
        return now?.generation !== before.generation || now?.metageneration !== before.metageneration;
      }).length,
    };
  }
  return summary;
}

async function main() {
  const { values } = await import('node:util').then(({ parseArgs }) =>
    parseArgs({
      options: {
        project: { type: 'string' },
        apply: { type: 'string' },
        out: { type: 'string' },
        concurrency: { type: 'string', default: '6' },
      },
    })
  );
  const project = values.project ?? '';
  if (!PROJECTS.includes(project)) throw new Error('Pass --project urm-app or --project urm-app-staging');
  if (!values.out) throw new Error('Pass --out with a folder for the per-image result file');
  const { default: sharp } = await import('sharp');
  sharp.concurrency(2);
  const { applicationDefault, deleteApp, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getStorage } = await import('firebase-admin/storage');
  const app = initializeApp({ projectId: project, credential: applicationDefault() });
  try {
    const summary = await runImageVariantBatch({
      firestore: getFirestore(app),
      bucket: getStorage(app).bucket(project + '-images'),
      project,
      apply: values.apply,
      out: resolve(process.env.INIT_CWD ?? process.cwd(), values.out),
      concurrency: Number(values.concurrency),
    });
    console.log(JSON.stringify(summary, null, 2));
    const { verified } = summary;
    if (
      summary.needsAttention.some((row) => row.status === 'failed') ||
      verified?.incomplete.length ||
      verified?.unreadable.length ||
      verified?.originalsChanged
    )
      process.exitCode = 1;
  } finally {
    await deleteApp(app);
  }
}
if (require.main === module)
  main().catch((error) => {
    console.error(reasonOf(error));
    process.exitCode = 1;
  });
