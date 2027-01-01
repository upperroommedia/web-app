import { DocumentSnapshot } from 'firebase-admin/firestore';

/** Serialize each document's writes, resolve the current state rather than replaying an old
 * event, and confirm that the source stayed unchanged while Algolia processed the write.
 * Returns the confirmed version. */
export async function converge(
  read: () => Promise<DocumentSnapshot>,
  write: (snapshot: DocumentSnapshot) => Promise<void>,
  attempts = 6
): Promise<DocumentSnapshot> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const snapshot = await read();
    await write(snapshot);
    const current = await read();
    if (snapshot.exists === current.exists && (!snapshot.exists || snapshot.updateTime?.isEqual(current.updateTime!)))
      return snapshot;
  }
  throw new Error('Document kept changing during Algolia sync; retry required');
}

export interface QueuedIO {
  read(): Promise<DocumentSnapshot>;
  objectId(snapshot: DocumentSnapshot): string;
  /** Every ID this document's record may be stored under. Read again before each pass. */
  knownIds(): readonly (string | undefined)[];
  /** Each of these returns only once Algolia has published the change. */
  remove(objectId: string, snapshot: DocumentSnapshot): Promise<void>;
  save(objectId: string, snapshot: DocumentSnapshot): Promise<void>;
  settled?(objectId: string | undefined): Promise<void>;
}

/**
 * How a queued job brings one document up to date. The worker supplies the I/O, and the tests run
 * this same code against direct runs in every order.
 *
 * Every pass removes again what should not exist. That an ID was removed earlier in this run says
 * nothing about the index now: this run, or an overlapping direct one, may have written it since.
 */
export const syncQueued = (io: QueuedIO): Promise<DocumentSnapshot> =>
  converge(io.read, async (snapshot) => {
    const current = snapshot.exists ? io.objectId(snapshot) : undefined;
    for (const known of new Set(io.knownIds()))
      if (known !== undefined && known !== current) await io.remove(known, snapshot);
    if (current !== undefined) await io.save(current, snapshot);
    await io.settled?.(current);
  });
