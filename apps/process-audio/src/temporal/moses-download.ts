import { setTimeout as delay } from 'node:timers/promises';

// The initial file request runs without a format preflight on Moses.
// Only audio is eligible. A missing segment must fail the entire acquisition.
export const mosesFilePolicy = {
  selector: 'bestaudio[protocol=https]/bestaudio[protocol=http_dash_segments]',
  concurrency: '24',
  abortOnUnavailableFragments: true,
} as const;

/** Only a closed local file download can be repeated. Streaming, upload and
 * ambiguous provider writes are outside this retry boundary. */
export async function downloadMosesGuestFile(
  download: (attempt: 1 | 2) => Promise<string>,
  signal: AbortSignal,
  report: (diagnostic: { attempt: number; upstreamStatus: number; retry: boolean }) => void
): Promise<string> {
  for (const attempt of [1, 2] as const) {
    signal.throwIfAborted();
    try {
      return await download(attempt);
    } catch (error) {
      signal.throwIfAborted();
      const status =
        error instanceof Error && /^yt-dlp file download exited with code [1-9]\d*\. stderr:/.test(error.message)
          ? Number(/HTTP Error (403|500|502|503|504)\b/i.exec(error.message)?.[1])
          : undefined;
      if (!status) throw error;
      report({ attempt, upstreamStatus: status, retry: attempt === 1 });
      if (attempt === 2) throw error;
      await delay(1000, undefined, { signal });
    }
  }
  throw new Error('Moses download attempts exhausted.');
}
