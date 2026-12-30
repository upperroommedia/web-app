import { Context } from '@temporalio/activity';
import type { Database } from 'firebase-admin/database';
import type { Firestore } from 'firebase-admin/firestore';
import { CancelToken } from '../CancelToken';
import { createContext } from '../context';
import type { MediaJobRef } from './types';

import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';

const execute = promisify(execFile);

// A public video may return a temporary sign-in challenge. Only the same
// desktop and the same immutable request can establish that it is readable
// again. Never turn this observation into a shared authenticated session.
export async function checkDirectMediaBytes(
  ref: MediaJobRef,
  load: () => Promise<{ ref?: unknown; payload?: { youtubeUrl?: string } } | undefined>,
  read: (url: string) => Promise<Buffer>
) {
  const unavailable = { ready: false, generation: null };
  const request = await load();
  if (!request || !isDeepStrictEqual(request.ref, ref) || !request.payload?.youtubeUrl) return unavailable;
  if (!URL.canParse(request.payload.youtubeUrl)) return unavailable;
  const url = new URL(request.payload.youtubeUrl);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !['youtube.com', 'www.youtube.com', 'music.youtube.com', 'm.youtube.com', 'youtu.be'].includes(url.hostname)
  )
    return unavailable;
  const id =
    url.hostname === 'youtu.be'
      ? url.pathname.slice(1)
      : url.pathname === '/watch'
      ? url.searchParams.get('v')
      : /^\/(?:shorts|live|embed)\/([\w-]{11})$/.exec(url.pathname)?.[1];
  if (!id || !/^[\w-]{11}$/.test(id)) return unavailable;
  const bytes = await read('https://www.youtube.com/watch?v=' + id);
  if (bytes.length < 512 || !(bytes.readUInt32BE(0) === 0x1a45dfa3 || bytes.toString('ascii', 4, 8) === 'ftyp'))
    return unavailable;
  const latest = await load();
  if (!isDeepStrictEqual(latest?.ref, ref) || latest?.payload?.youtubeUrl !== request.payload.youtubeUrl)
    return unavailable;
  return { ready: true, generation: new Date().toISOString() };
}

/** Coalesce canaries in one worker; persist safe evidence so restart does not manufacture recovery. */
export function createMediaAuthenticationProbe(dependencies: {
  firestore: Firestore;
  database: Database;
  ytdlpPath: string;
}) {
  let running: Promise<{ ready: boolean; generation: string | null }> | undefined;
  let cached: { ready: boolean; generation: string | null; checkedAt: number } | undefined;
  return async (ref: MediaJobRef): Promise<{ ready: boolean; generation: string | null }> => {
    if (
      process.env.PROCESS_AUDIO_TEMPORAL_YOUTUBE_RENDER_TARGET === 'moses' &&
      Context.current().info.taskQueue === 'urm-moses-youtube' &&
      ref.projectId === process.env.FIREBASE_PROJECT_ID
    ) {
      const signal = Context.current().cancellationSignal;
      const doc = dependencies.firestore.collection('temporalMediaRequests').doc(ref.jobId);
      const result = await checkDirectMediaBytes(
        ref,
        async () => (await doc.get()).data(),
        async (url) => {
          try {
            const { stdout } = await execute(
              dependencies.ytdlpPath,
              [
                '--ignore-config',
                '--no-playlist',
                '--test',
                '--no-progress',
                '--no-part',
                '--no-continue',
                '--no-js-runtimes',
                '--js-runtimes',
                'deno:/usr/local/bin/deno',
                '-f',
                'bestaudio[protocol=https]',
                '-o',
                '-',
                url,
              ],
              { encoding: 'buffer', timeout: 35000, maxBuffer: 1024 * 1024, signal }
            );
            return stdout;
          } catch {
            signal.throwIfAborted();
            return Buffer.alloc(0);
          }
        }
      );
      signal.throwIfAborted();
      return result;
    }
    if (cached && Date.now() - cached.checkedAt < 60_000) return { ready: cached.ready, generation: cached.generation };
    if (running) return running;
    const { runAuthenticatedYouTubeMediaByteCanary, withYouTubeCancellation } = await import('../processYouTubeUrl');
    if (running) return running;
    const context = Context.current();
    const token = new CancelToken();
    const abort = () => token.cancel();
    context.cancellationSignal.addEventListener('abort', abort, { once: true });
    if (context.cancellationSignal.aborted) abort();
    const timer = setInterval(() => context.heartbeat({ scope: 'authenticated' }), 10_000);
    timer.unref();
    running = withYouTubeCancellation(token, async () => {
      const report = await runAuthenticatedYouTubeMediaByteCanary(
        dependencies.ytdlpPath,
        dependencies.database,
        createContext(ref.sermonId, 'temporal-authentication-canary')
      );
      context.cancellationSignal.throwIfAborted();
      const ready = report.succeeded && report.bytesDownloaded > 0 && report.scope === 'authenticated';
      const generation = ready ? report.checkedAt : null;
      await dependencies.firestore
        .collection('temporalMediaRecovery')
        .doc('authenticated')
        .set({
          ready,
          generation,
          checkedAt: report.checkedAt,
          bytesDownloaded: report.bytesDownloaded,
          failureClass: report.failureClass ?? null,
        });
      cached = { ready, generation, checkedAt: Date.now() };
      return { ready, generation };
    });
    try {
      return await running;
    } finally {
      clearInterval(timer);
      context.cancellationSignal.removeEventListener('abort', abort);
      if (context.cancellationSignal.aborted) token.cancel();
      await token.waitForProcesses();
      running = undefined;
    }
  };
}
