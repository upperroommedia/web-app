import { readYouTubeRenderHeadTarget } from '../../../process-audio/src/temporal/youtube-render-target';
import {
  createStagingYouTubeRenderAuthority,
  createStagingYouTubeRenderSelector,
  type YouTubeRenderChoice,
} from './youtube-render-selection';
import { YOUTUBE_ACQUISITIONS } from '../../../process-audio/src/temporal/hetzner-acquisition-store';
import {
  reserveYouTubeRenderDispatch,
  retainedYouTubeRenderSlot,
  youtubeRenderSlot,
} from '../../../process-audio/src/temporal/hetzner-render-slot';
import { awaitYouTubeRenderDrain } from '../../../process-audio/src/temporal/hetzner-render-drain';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import type { Bucket } from '@google-cloud/storage';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import type { WorkerWitness } from './worker-witness';
import type { MediaJobRef, MediaArchiveWait } from '../../../process-audio/src/temporal/types';
import {
  createHetznerAcquisitionTransport,
  youtubeAcquisitionId,
} from '../../../process-audio/src/temporal/hetzner-acquisition';
import {
  prepareNativeYouTubeEpisode,
  recordNativeYouTubeArchiveWait,
  recordNativeYouTubeRenderArchiveWait,
  readPreparedYouTubeEpisodeInTransaction,
} from '../../../process-audio/src/temporal/hetzner-acquisition-episode';
import { waitForYouTubeRender } from '../../../process-audio/src/temporal/hetzner-render-client';
import { adoptYouTubeRender } from '../../../process-audio/src/temporal/hetzner-render-receipt';
const fail = (): never => {
  throw ApplicationFailure.nonRetryable(
    'YouTube acquisition binding is unavailable.',
    'YOUTUBE_ACQUISITION_BINDING_REQUIRED'
  );
};
interface RuntimeYouTubeBinding {
  projectId: string;
  firestore: Firestore;
  witness?: WorkerWitness;
  assertCurrent: (tx: Transaction, ref: MediaJobRef) => Promise<unknown>;
}

function runtimeBinding(o: RuntimeYouTubeBinding) {
  const mode = process.env.TEMPORAL_MEDIA_YOUTUBE_ACQUISITION;
  if (mode === undefined) return undefined;
  if (
    mode !== 'hetzner-render-v1' ||
    process.env.TEMPORAL_MEDIA_YOUTUBE_RENDER_TARGET !== 'moses' ||
    o.projectId !== 'urm-app-staging' ||
    process.env.TEMPORAL_WORKER_HOSTING !== 'cloud-run'
  )
    return fail();
  const authority = createStagingYouTubeRenderAuthority(process.env, o.firestore);
  if (!authority) return fail();
  const selectNewTarget = createStagingYouTubeRenderSelector(authority.load);
  return async (
    ref: MediaJobRef,
    signal: AbortSignal,
    archiveResume?: MediaArchiveWait,
    authenticationGeneration?: string
  ) => {
    signal.throwIfAborted();
    const { caller, invocation } = invocationBinding(o, 'acquireMedia');
    const renderTarget = 'moses' as const;
    const existing = await o.firestore.collection(YOUTUBE_ACQUISITIONS).doc(youtubeAcquisitionId(ref)).get();
    signal.throwIfAborted();
    // Never move a previously claimed episode across hosts or dispatch to a retired origin.
    if (existing.exists && readYouTubeRenderHeadTarget(existing) !== renderTarget) return fail();
    const choice: YouTubeRenderChoice | undefined = existing.exists ? undefined : await selectNewTarget(signal);
    if (choice && choice.target !== renderTarget) return fail();
    signal.throwIfAborted();
    // The preparation transaction joins the saved episode and target again.
    // If admission raced this read, it cannot authorize a competing host.
    const episodeId = await prepareNativeYouTubeEpisode({
      archiveResume,
      render: true,
      authenticationGeneration,
      renderTarget,
      ...(choice
        ? { renderRuntime: { runtimeId: choice.runtimeId, commit: choice.commit } }
        : { requireExistingRender: true }),
      invocation,
      firestore: o.firestore,
      ref,
      caller,
      assertCurrent: async (tx, bound) => {
        signal.throwIfAborted();
        await o.assertCurrent(tx, bound);
        if (choice) {
          const selected = (await authority.read(tx))[choice.target];
          if (!selected || selected.commit !== choice.commit || selected.runtimeId !== choice.runtimeId) return fail();
        }
        signal.throwIfAborted();
      },
    });
    signal.throwIfAborted();
    return { caller, episodeId, renderTarget };
  };
}

function invocationBinding(o: RuntimeYouTubeBinding, type: 'acquireMedia' | 'recoverMediaAuthentication') {
  const w = o.witness,
    cloud = w?.cloudRun;
  if (
    !w ||
    !cloud ||
    cloud.projectId !== o.projectId ||
    cloud.region !== 'us-central1' ||
    cloud.serviceAccount !== `tw-m-${w.buildId.slice(0, 20)}@urm-app-staging.iam.gserviceaccount.com` ||
    !/^[a-f0-9]{40}$/.test(w.buildId) ||
    !cloud.instanceId
  )
    return fail();
  const info = Context.current().info;
  if (info.activityType !== type || !info.workflowExecution) return fail();
  return {
    caller: { buildId: w.buildId, serviceAccount: cloud.serviceAccount, instanceId: cloud.instanceId },
    invocation: {
      workflowId: info.workflowExecution.workflowId,
      runId: info.workflowExecution.runId,
      activityId: info.activityId,
      attempt: info.attempt,
    },
  };
}

async function observeRenderUntilCancelled<T>(
  o: RuntimeYouTubeBinding,
  ref: MediaJobRef,
  signal: AbortSignal,
  wait: () => Promise<T>
) {
  try {
    return await wait();
  } catch (error) {
    if (signal.aborted) {
      const context = Context.current();
      await awaitYouTubeRenderDrain({
        firestore: o.firestore,
        ref,
        stop: true,
        heartbeat: () => context.heartbeat({ stage: 'youtube-render-drain' }),
      });
      signal.throwIfAborted();
    }
    throw error;
  }
}
export function createRuntimeYouTubeRender(o: RuntimeYouTubeBinding & { bucket: Bucket }) {
  const bind = runtimeBinding(o);
  if (!bind) return undefined;
  return async (
    ref: MediaJobRef,
    signal: AbortSignal,
    archiveResume?: MediaArchiveWait,
    authenticationGeneration?: string
  ) => {
    const render = async ({ caller, episodeId, renderTarget }: NonNullable<Awaited<ReturnType<typeof bind>>>) => {
      const verifiedCallerEmail = caller.serviceAccount;
      const transport = createHetznerAcquisitionTransport(o.projectId, { episodeId }, renderTarget);
      const context = Context.current();
      const heartbeat = () => context.heartbeat({ stage: 'youtube-render' });
      const completed = await observeRenderUntilCancelled(o, ref, signal, () =>
        waitForYouTubeRender({
          ref,
          signal,
          request: transport,
          heartbeat,
          authorizeDispatch: () =>
            reserveYouTubeRenderDispatch({
              firestore: o.firestore,
              signal,
              assertCurrent: (tx) => o.assertCurrent(tx, ref),
              read: async (tx) => {
                const { episode, execution, root } = await readPreparedYouTubeEpisodeInTransaction(tx, {
                  ...o,
                  ref,
                  verifiedCallerEmail,
                  render: true,
                });
                if (episode.id !== episodeId) return fail();
                return {
                  dispatch: await tx.get(execution.ref.collection('render').doc('dispatch')),
                  body: { schemaVersion: 1, ref, episodeId: episode.id },
                  slot: youtubeRenderSlot(ref, episode.id),
                  transferFrom: episode.predecessor?.authenticationGeneration
                    ? retainedYouTubeRenderSlot(
                        ref,
                        episode.predecessor.id,
                        episode.predecessor.authenticationGeneration
                      )
                    : undefined,
                  active: root.get('renderStopped') !== true && execution.get('renderClaim') === undefined,
                };
              },
            }),
        })
      );
      if (completed === 'cancelled') return { kind: 'cancelled' } as const;
      const result = await adoptYouTubeRender({ ...o, ref, signal, verifiedCallerEmail, episodeId });
      if (result.kind !== completed) return fail();
      return result;
    };
    const original = await bind(ref, signal, archiveResume, authenticationGeneration);
    if (!original) return fail();
    const result = await render(original);
    if (result.kind === 'cancelled') return { kind: 'cancelled' } as const;
    if (result.kind === 'waiting_auth')
      return { kind: 'waiting_auth', recoveryGeneration: null, hostBound: true } as const;
    if (result.kind === 'waiting_archive') return { kind: 'waiting_archive', hostBound: true } as const;
    if (result.kind === 'restricted') return { kind: 'restricted' } as const;
    if (result.kind !== 'rendered') return fail();
    return { kind: 'ready', hostBound: true } as const;
  };
}

export function createRuntimeYouTubeRenderAuthentication(o: RuntimeYouTubeBinding) {
  if (!runtimeBinding(o)) return undefined;
  // The only renderer is guest-only. Never start a browser login or contact
  // the former authenticated host, even for an old authentication signal.
  return async () => ({ ready: false, generation: null });
}

/** The existing projection Activity records archive intent before the native
 * Workflow timer. Local/traditional jobs with no remote delegation are unchanged.
 * HTTP and the host cannot call this native projection entrypoint. */
export function createRuntimeYouTubeArchiveWaitRecorder(o: {
  projectId: string;
  firestore: Firestore;
  witness?: WorkerWitness;
  assertCurrent: (tx: Transaction, ref: MediaJobRef) => Promise<unknown>;
}) {
  if (o.projectId !== 'urm-app-staging') return undefined;
  return async (ref: MediaJobRef, wait: MediaArchiveWait) => {
    const wall = Date.now(),
      mono = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined, context: Context | undefined;
    const fresh = () => {
      if (Date.now() < wall || Date.now() - wall >= 5000 || performance.now() - mono >= 5000)
        throw new Error('ARCHIVE_OBSERVATION_EXPIRED');
    };
    const work = async () => {
      context = Context.current();
      context.cancellationSignal.throwIfAborted();
      const { youtubeAcquisitionId } = await import('../../../process-audio/src/temporal/hetzner-acquisition');
      const root = await o.firestore.doc(`temporalYouTubeAcquisitions/${youtubeAcquisitionId(ref)}`).get();
      fresh();
      if (!root.exists) return;
      context.cancellationSignal.throwIfAborted();
      const info = context.info,
        w = o.witness;
      if (
        !info.workflowExecution ||
        info.activityType !== 'projectMediaWaiting' ||
        !w?.cloudRun ||
        w.cloudRun.projectId !== o.projectId ||
        w.cloudRun.region !== 'us-central1' ||
        !/^[a-f0-9]{40}$/.test(w.buildId)
      )
        return fail();
      const record =
        root.get('renderProtocol') === 1 ? recordNativeYouTubeRenderArchiveWait : recordNativeYouTubeArchiveWait;
      await record({
        firestore: o.firestore,
        ref,
        wait,
        sourceBuildId: w.buildId,
        invocation: {
          workflowId: info.workflowExecution.workflowId,
          runId: info.workflowExecution.runId,
          activityId: info.activityId,
          attempt: info.attempt,
        },
        assertCurrent: async (tx, bound) => {
          fresh();
          context!.cancellationSignal.throwIfAborted();
          await o.assertCurrent(tx, bound);
          fresh();
          context!.cancellationSignal.throwIfAborted();
        },
      });
      fresh();
      context.cancellationSignal.throwIfAborted();
    };
    try {
      await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('ARCHIVE_OBSERVATION_EXPIRED')), 5000);
        }),
      ]);
      fresh();
    } catch {
      if (context?.cancellationSignal.aborted) context.cancellationSignal.throwIfAborted();
      throw ApplicationFailure.create({
        message: 'YouTube archive wait cannot be verified.',
        type: 'YOUTUBE_ARCHIVE_WAIT_UNCONFIRMED',
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
