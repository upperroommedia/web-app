import { assert, choice, host, test } from '@anomaly/tear/mbt';
import { Firestore } from 'firebase-admin/firestore';
import { normalizeUploadSource } from '../../src/temporal/sourceSessions';

// Admission planning only. Never invoke the returned Firestore reservation.
const db = new Firestore({ projectId: 'demo-tear' });
const file = {
  type: 'file',
  name: 'test.mp3',
  size: 123,
  lastModified: 1,
  fingerprint: { algorithm: 'sha256-chunks-v1', chunkBytes: 4194304, value: 'a'.repeat(64) },
};
const youtube = { type: 'youtube', url: 'https://www.youtube.com/watch?v=axvWJfDgsi4' };
type Action = { op: 'file' | 'youtube'; length: number; role: 'publisher' | 'uploader'; auto: boolean };
const admission = host<null, Action, string, null>({
  open: () => null,
  act(_, a) {
    const seriesId = 's'.repeat(a.length);
    try {
      const plan = normalizeUploadSource(
        {
          sermon: { title: 'Test', seriesId },
          source: a.op === 'file' ? file : youtube,
          trimStart: 0,
          duration: 60,
          listIds: ['L'],
          publishAfterProcessing: a.auto,
        },
        'me',
        'test',
        db,
        { actorRole: a.role }
      );
      const publication = plan.payload.publication as { seriesId?: string; listIds: string[] } | undefined;
      if (a.auto && a.role === 'uploader') return 'unauthorized';
      if (!a.auto) return publication ? 'unrequested' : 'ok';
      return publication?.seriesId === seriesId && publication.listIds.join() === 'L' ? 'ok' : 'lost-destination';
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'permission-denied' && a.auto && a.role === 'uploader') return 'ok';
      if (code === 'invalid-argument' && a.length > 200) return 'ok';
      throw e;
    }
  },
  observe: () => null,
});
export default test<Action, undefined, { admission: typeof admission }>({
  id: 'upload',
  hosts: { admission },
  maxSteps: 5,
  choices: () => [
    choice<Action>({ op: 'youtube', length: 200, role: 'publisher', auto: true }),
    choice<Action>({ op: 'file', length: 201, role: 'publisher', auto: true }),
    choice<Action>({ op: 'file', length: 20, role: 'uploader', auto: true }),
    choice<Action>({ op: 'youtube', length: 20, role: 'publisher', auto: false }),
  ],
  act(w, a) {
    w.hosts.admission.send(a);
  },
  reply(_, __, reply) {
    assert(reply === 'ok', 'preserve-or-reject-publication');
  },
});
