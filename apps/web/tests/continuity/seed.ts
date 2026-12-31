import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp, getFirestore } from 'firebase-admin/firestore';

export const PROJECT = 'demo-temporal-ci';
export const PASSWORD = 'continuity-only';
export const accounts = {
  admin: { uid: 'continuity-admin', email: 'admin@continuity.test', displayName: 'Alpha Admin', role: 'admin' },
  publisher: {
    uid: 'continuity-publisher',
    email: 'publisher@continuity.test',
    displayName: 'Beta Publisher',
    role: 'publisher',
  },
  uploader: {
    uid: 'continuity-uploader',
    email: 'uploader@continuity.test',
    displayName: 'Gamma Uploader',
    role: 'uploader',
  },
} as const;
export type Account = keyof typeof accounts;

const HOUR = 3_600_000;
const START = Date.now();
/** Rows whose publishing job is older than the shared 100-job window, so each card looks its own up. */
const inReview = [0, 1, 3];
const COUNT = 30;
export const sermons = Array.from({ length: COUNT }, (_, index) => ({
  id: `continuity-sermon-${String(index).padStart(2, '0')}`,
  title: `Continuity Homily ${index + 1}`,
  at: START - index * 9 * HOUR,
  uploaderId: (index === COUNT - 1 ? accounts.uploader : index % 2 ? accounts.publisher : accounts.admin).uid as string,
}));
export const seriesIds = Array.from({ length: 6 }, (_, index) => `continuity-series-${index}`);
/** Published to Subsplash, unlike the others. Its remote answer comes from the `remote` fixture. */
export const linkedSeriesId = seriesIds[2];
/** Positions count from the bottom, so the last sermon is shown first. */
export const seriesSermons = [1, 2, 4].map((index) => sermons[index].id);

export function admin() {
  for (const host of [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_AUTH_EMULATOR_HOST])
    if (!host?.startsWith('127.0.0.1:')) throw new Error('Continuity checks only run against the local test emulators');
  const app = getApps()[0] ?? initializeApp({ projectId: PROJECT });
  return { auth: getAuth(app), db: getFirestore(app) };
}

const image = (name: string, type: 'square' | 'wide') => ({
  id: `continuity-${name}`,
  size: 'original',
  type,
  width: 512,
  height: 512,
  downloadLink: `http://127.0.0.1:3004/URM_icon.png?image=${name}`,
  name,
  dateAddedMillis: START,
  averageColorHex: '#55616f',
});

export const job = (jobId: string, values: Record<string, unknown>) => ({
  schemaVersion: 1,
  projectId: PROJECT,
  jobId,
  workflowId: jobId,
  generation: 1,
  revision: 1,
  requestedBy: accounts.publisher.uid,
  requestId: jobId,
  createdAt: START,
  updatedAt: START,
  steps: [],
  actions: [],
  ...values,
});

export default async function seed() {
  const { auth, db } = admin();
  for (const { role, ...account } of Object.values(accounts)) {
    await auth.createUser({ ...account, password: PASSWORD, emailVerified: true }).catch((error) => {
      if (error.code !== 'auth/uid-already-exists') throw error;
    });
    await auth.setCustomUserClaims(account.uid, { role });
    await db.doc(`walkthroughPreferences/${account.uid}/roles/${role}`).set({ dismissedThrough: 2 ** 31 - 1 });
  }
  const batch = db.batch();
  for (let index = 0; index < 110; index++)
    batch.set(
      db.doc(`durableJobs/continuity-recent-${index}`),
      job(`continuity-recent-${index}`, {
        kind: 'list.sync',
        entity: { type: 'list', id: `list-${index}`, label: 'List' },
        state: 'succeeded',
        createdAt: START - index,
        finishedAt: START,
      })
    );
  sermons.forEach(({ id, title, at, uploaderId }, index) => {
    const review = inReview.includes(index);
    if (review)
      batch.set(
        db.doc(`durableJobs/continuity-publish-${id}`),
        job(`continuity-publish-${id}`, {
          kind: 'sermon.publish',
          entity: { type: 'sermon', id, label: title },
          state: 'needs_attention',
          createdAt: START - 300 * HOUR,
          steps: [{ id: 'lists', label: 'Lists', state: 'waiting' }],
        })
      );
    batch.set(db.doc(`sermons/${id}`), {
      title,
      subtitle: 'Sunday Homily',
      description: 'Synthetic sermon for list continuity checks.',
      speakers: [{ id: 'speaker', name: 'Test Speaker', images: [] }],
      topics: [],
      date: Timestamp.fromMillis(at),
      sourceStartTime: 0,
      durationSeconds: 1500,
      status: { audioStatus: 'PROCESSED', soundCloud: 'NOT_UPLOADED', subsplash: 'NOT_UPLOADED' },
      images: [image(`square-${index}`, 'square')],
      numberOfLists: 4,
      numberOfListsUploadedTo: 1,
      createdAtMillis: at,
      editedAtMillis: at,
      searchPending: false,
      uploaderId,
      ...(index % 3 === 0 ? { seriesId: seriesIds[0] } : {}),
      ...(review
        ? {
            automaticPublication: 'review',
            activeDurableJobs: {
              publishing: { projectId: PROJECT, jobId: `continuity-publish-${id}`, generation: 1 },
            },
          }
        : {}),
    });
  });
  seriesIds.forEach((id, index) => {
    batch.set(db.doc(`series/${id}`), {
      id,
      name: `Continuity Series ${index + 1}`,
      subtitle: 'Synthetic series',
      images: [image(`wide-${index}`, 'wide')],
      itemCount: seriesSermons.length,
      publishedItemCount: 0,
      ...(id === linkedSeriesId ? { subsplashId: 'continuity-remote' } : {}),
      status: 'draft',
      ownerId: accounts.admin.uid,
      createdAt: Timestamp.fromMillis(START - index * HOUR),
      updatedAt: Timestamp.fromMillis(START - index * HOUR),
    });
    seriesSermons.forEach((sermonId, position) =>
      batch.set(db.doc(`series/${id}/seriesItems/${sermonId}`), {
        position: position + 1,
        addedAt: Timestamp.fromMillis(START),
        publishedToSubsplash: id === linkedSeriesId,
        ...(id === linkedSeriesId ? { sermonSubsplashId: `media-${sermonId}` } : {}),
      })
    );
  });
  await batch.commit();
}
