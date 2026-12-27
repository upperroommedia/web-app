import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, createReadStream, statSync } from 'node:fs';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const endpoint = '/v1/youtube/guest-audio';
const sectionEndpoint = '/v2/youtube/guest-audio-section';
const bodyLimit = 256;
const byteLimit = 200 * 1024 * 1024;
const timeLimit = 120_000;

class RequestFailure extends Error {
  constructor(status, reason) {
    super('Guest audio unavailable');
    this.status = status;
    if (reason) this.diagnostic = { reason };
  }
}

class GuestToolExited extends RequestFailure {
  constructor() {
    super(502);
  }
}

function failResponse(res, status) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  // Distinguish an actual downloader failure from a tunnel/host outage.
  res.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close',
    ...(status === 425 ? { 'X-Moses-Download': 'format_pending' } : {}),
    ...([502, 504].includes(status) ? { 'X-Moses-Download': 'failed' } : {}) });
  res.end('Guest audio unavailable\n');
}

function validSectionValue(value, limit, allowZero) {
  return typeof value === 'number' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(String(value)) && !Object.is(value, -0) &&
    value <= limit && (allowZero ? value >= 0 : value > 0);
}

function readAcquisitionRequest(req, signal, section) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function cleanup() {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    }
    function onError(error) {
      cleanup();
      req.pause();
      reject(error);
    }
    function onAbort() {
      onError(signal.reason);
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > bodyLimit) return onError(new RequestFailure(413));
      chunks.push(chunk);
    }
    function onEnd() {
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const value = JSON.parse(raw);
        if (!value || typeof value.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(value.videoId)) throw new Error();
        if (!section) {
          // A one-member object has no legal comma. Reject duplicate keys.
          if (raw.includes(',') || Object.keys(value).length !== 1) throw new Error();
        } else if (JSON.stringify(value) !== raw || Object.keys(value).sort().join() !== 'durationSeconds,startSeconds,videoId' ||
            !validSectionValue(value.startSeconds, 86_400, true) || !validSectionValue(value.durationSeconds, 3_600, false)) {
          throw new Error();
        }
        resolve(value);
      } catch {
        reject(new RequestFailure(400));
      }
    }
    signal.throwIfAborted();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

class GroupCleanupFailure extends RequestFailure {
  constructor() {
    super(503);
  }
}

async function confirmGroupExit(pid) {
  if (!pid) return;
  // A descendant may have closed its pipes before the direct child's close.
  // If the kernel still reports the group, keep the service out of rotation.
  const deadline = performance.now() + 1000;
  do {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw new GroupCleanupFailure();
    }
    await delay(20);
  } while (performance.now() < deadline);
  throw new GroupCleanupFailure();
}

// Run each fixed executable in its own POSIX process group. Its output consumer
// may fail first (size limit, disk error). Always join the native close event.
async function runTool(tool, executable, args, directory, signal, consume) {
  signal.throwIfAborted();
  const child = spawn(executable, args, {
    cwd: directory,
    detached: true,
    env: { HOME: directory, TMPDIR: directory, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Drain stderr continuously. Only fixed labels and numeric codes may leave this scope.
  let tail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { tail = (tail + chunk).slice(-16384); });
  let failed = false;
  child.stderr.on('error', () => { failed = true; });
  const closed = new Promise((resolve) => {
    child.once('error', () => { failed = true; });
    child.once('close', (code, exitSignal) => resolve({ code, exitSignal }));
  });
  function killGroup() {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') failed = true;
    }
  }
  // Also stop descendants which keep running after their immediate parent exits.
  child.once('exit', killGroup);
  signal.addEventListener('abort', killGroup, { once: true });
  try {
    await consume(child.stdout);
    await closed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) killGroup();
    await closed;
    signal.removeEventListener('abort', killGroup);
    await confirmGroupExit(child.pid);
  }
  signal.throwIfAborted();
  const { code, exitSignal } = await closed;
  if (failed || !child.pid || exitSignal !== null || code !== 0) {
    const error = !failed && child.pid && !exitSignal && code > 0 ? new GuestToolExited() : new RequestFailure(502);
    const httpStatus = tail.match(/HTTP Error ([45]\d\d)\b/i)?.[1];
    error.diagnostic = {
      tool, exitCode: code, signal: exitSignal,
      upstreamStatus: httpStatus ? Number(httpStatus) : undefined,
      formatId: tail.match(/Downloading 1 format\(s\): (\d{1,5})\b/)?.[1],
      challengeFailed: /challenge solving failed|error solving .*? challenge/i.test(tail),
      reason: failed || !child.pid ? 'tool_start_or_io' : exitSignal ? 'tool_signal'
        : /sign in to confirm|confirm you.re not a bot/i.test(tail) ? 'sign_in_required'
        : /requested format is not available/i.test(tail) ? 'format_unavailable'
        : /larger than max-filesize/i.test(tail) ? 'size_limit'
        : httpStatus ? 'upstream_http' : 'tool_exit',
    };
    throw error;
  }
}

async function acquire(videoId, file, directory, config, signal) {
  const hash = createHash('sha256');
  let size = 0;
  await runTool('yt-dlp', config.ytDlpPath, [
    '--ignore-config', '--no-plugin-dirs', '--no-remote-components',
    '--no-cookies', '--no-cookies-from-browser', '--no-cache-dir', '--no-playlist',
    '--retries', '0', '--extractor-retries', '0', '--fragment-retries', '0',
    '--max-filesize', String(config.maxBytes), '--fixup', 'never',
    // An ended livestream may only expose DASH audio while YouTube builds
    // the direct file. Stay audio-only and fail rather than skipping a gap.
    '--no-progress', '--abort-on-unavailable-fragments', '--concurrent-fragments', '24',
    '-f', 'bestaudio[protocol=https]/bestaudio[protocol=http_dash_segments]', '-o', '-', '--',
    'https://www.youtube.com/watch?v=' + videoId,
  ], directory, signal, async (stdout) => {
    for await (const chunk of stdout) {
      signal.throwIfAborted();
      size += chunk.length;
      if (size > config.maxBytes) throw new RequestFailure(502, 'size_limit');
      await file.writeFile(chunk);
      hash.update(chunk);
    }
  });
  if (size === 0) throw new RequestFailure(502, 'empty_audio');
  if ((await file.stat()).size !== size) throw new RequestFailure(502, 'size_mismatch');
  return { size, digest: hash.digest('hex') };
}

async function acquireSection({ videoId, startSeconds, durationSeconds }, directory, config, signal) {
  const source = join(directory, 'source.audio');
  const file = await open(source, 'wx+', 0o600);
  try {
    await acquire(videoId, file, directory, config, signal);
  } catch (error) {
    // runTool joins the process group before propagating a known exit. The
    // request handler also removes scratch before returning this refusal.
    if (error instanceof GuestToolExited && !signal.aborted) error.status = 422;
    throw error;
  } finally {
    await file.close();
  }
  // Seek and encode from the bounded local file. The YouTube stream for the
  // incident source could be downloaded directly, but did not finish remote seeking.
  const path = join(directory, 'section.mka');
  await runTool('ffmpeg', config.ffmpegPath, [
    '-nostdin', '-v', 'error', '-xerror', '-ss', String(startSeconds),
    '-protocol_whitelist', 'file', '-i', source, '-t', String(durationSeconds),
    '-map', '0:a:0', '-vn', '-c:a', 'libopus', '-b:a', '96k', '-f', 'matroska', '-n', path,
  ], directory, signal, async (stdout) => {
    for await (const _chunk of stdout) signal.throwIfAborted();
  });
  await rm(source);
  const metadata = await lstat(path);
  if (!metadata.isFile() || !boundedInteger(metadata.size, config.maxBytes)) throw new RequestFailure(502);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > config.maxBytes) throw new RequestFailure(502, 'size_limit');
    hash.update(chunk);
  }
  if (size !== metadata.size) throw new RequestFailure(502);
  return { path, size, digest: hash.digest('hex') };
}

async function validateAudio(path, directory, ffprobePath, signal, expectedDuration) {
  const chunks = [];
  let size = 0;
  await runTool('ffprobe', ffprobePath, [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,ogg,aac,mp3,flac,wav',
    '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets:format=duration',
    '-of', 'json', path,
  ], directory, signal, async (stdout) => {
    for await (const chunk of stdout) {
      size += chunk.length;
      if (size > 16_384) throw new RequestFailure(502);
      chunks.push(chunk);
    }
  });
  const { streams, format } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const duration = Number(format?.duration);
  const packets = Number(streams?.[0]?.nb_read_packets);
  if (!Array.isArray(streams) || streams.length !== 1 || streams[0].codec_type !== 'audio' ||
      !Number.isSafeInteger(packets) || packets < 1 || !Number.isFinite(duration) || duration <= 0 ||
      (expectedDuration !== undefined && Math.abs(duration - expectedDuration) > 2)) {
    throw new RequestFailure(502, 'invalid_media');
  }
}

function boundedInteger(value, limit) {
  return Number.isSafeInteger(value) && value >= 1 && value <= limit;
}

export function createGuestAudioServer({
  token, ytDlpPath, ffprobePath, ffmpegPath, scratchRoot = tmpdir(), timeoutMs = timeLimit,
  maxBytes = byteLimit, shutdownSignal,
  canaryVideoId, checkIntervalMs = 600_000, maxCheckAgeMs = 900_000,
}) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Buffer.from(token, 'base64url').toString('base64url') !== token ||
      ![ytDlpPath, ffprobePath, scratchRoot, ...(ffmpegPath === undefined ? [] : [ffmpegPath])]
        .every((path) => typeof path === 'string' && isAbsolute(path)) ||
      !boundedInteger(timeoutMs, timeLimit) || !boundedInteger(maxBytes, byteLimit) ||
      (canaryVideoId !== undefined && (typeof canaryVideoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(canaryVideoId))) ||
      !boundedInteger(checkIntervalMs, 86_400_000) || !boundedInteger(maxCheckAgeMs, 172_800_000) ||
      maxCheckAgeMs <= checkIntervalMs || process.platform === 'win32') {
    throw new Error('Invalid guest acquisition configuration');
  }
  for (const executable of [ytDlpPath, ffprobePath, ...(ffmpegPath === undefined ? [] : [ffmpegPath])]) {
    if (!statSync(executable).isFile()) throw new Error('Invalid guest executable');
    accessSync(executable, constants.X_OK);
  }
  if (!statSync(scratchRoot).isDirectory()) throw new Error('Invalid guest scratch root');
  accessSync(scratchRoot, constants.W_OK | constants.X_OK);
  const credential = Buffer.from('Bearer ' + token);
  const config = { ytDlpPath, ffmpegPath, maxBytes };
  let busy = false;
  let cleanupFailed = false;
  let lastCheck;
  let activeCheck;
  let timer;
  const stopped = () => cleanupFailed || shutdownSignal?.aborted || !server.listening;

  async function checkDownload(controller) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(timeoutMs, 45_000))]);
    let directory;
    let file;
    let result;
    try {
      directory = await mkdtemp(join(scratchRoot, 'moses-check-'));
      const path = join(directory, 'audio');
      file = await open(path, 'wx+', 0o600);
      const { size } = await acquire(canaryVideoId, file, directory,
        { ...config, maxBytes: Math.min(maxBytes, 4 * 1024 * 1024) }, signal);
      await validateAudio(path, directory, ffprobePath, signal);
      signal.throwIfAborted();
      result = { ok: true, bytes: size };
    } catch (error) {
      if (error instanceof GroupCleanupFailure) cleanupFailed = true;
      result = { ok: false, reason: signal.aborted ? 'timeout' : 'download_or_validation_failed' };
    } finally {
      try {
        await file?.close();
      } catch { cleanupFailed = true; }
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } catch { cleanupFailed = true; }
    }
    // Preemption by real work is neither a failed check nor new evidence.
    if (!controller.signal.aborted) {
      lastCheck = { ...result, checkedAt: new Date().toISOString() };
      console.info('YouTube guest check', lastCheck);
    }
  }

  function schedule(waitMs) {
    if (!canaryVideoId || stopped()) return;
    timer = setTimeout(async () => {
      if (stopped()) return;
      const retryMs = Math.min(checkIntervalMs, 30_000);
      if (busy) return schedule(retryMs);
      const controller = new AbortController();
      activeCheck = { controller, done: checkDownload(controller) };
      await activeCheck.done;
      activeCheck = undefined;
      schedule(controller.signal.aborted ? retryMs : checkIntervalMs);
    }, waitMs);
    timer.unref();
  }

  function status(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return failResponse(res, 405);
    const live = !stopped();
    let body = { ok: live, service: 'moses-guest' };
    if (req.url === '/readyz') {
      let dependencies = true;
      try {
        for (const path of [ytDlpPath, ffprobePath, ffmpegPath].filter(Boolean)) {
          if (!statSync(path).isFile()) dependencies = false;
          accessSync(path, constants.X_OK);
        }
        if (!statSync(scratchRoot).isDirectory()) dependencies = false;
        accessSync(scratchRoot, constants.W_OK | constants.X_OK);
      } catch { dependencies = false; }
      const age = lastCheck && Date.now() - Date.parse(lastCheck.checkedAt);
      const fresh = age >= 0 && age <= maxCheckAgeMs;
      const ready = live && dependencies && fresh && lastCheck.ok;
      body = { ...body, ok: ready, ready, dependencies, busy,
        youtube: { ...lastCheck, fresh, checking: Boolean(activeCheck), intervalMs: checkIntervalMs, maxAgeMs: maxCheckAgeMs } };
    }
    res.writeHead(body.ok ? 200 : 503, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  const server = createServer({
    maxHeaderSize: 4096, headersTimeout: 10_000, requestTimeout: timeLimit,
    connectionsCheckingInterval: 1000, keepAliveTimeout: 1000,
  }, async (req, res) => {
    if (req.url === '/healthz' || req.url === '/readyz') return status(req, res);
    const section = req.url === sectionEndpoint;
    if (section ? !ffmpegPath : req.url !== endpoint) return failResponse(res, 404);
    if (req.method !== 'POST') return failResponse(res, 405);
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (req.headersDistinct.authorization?.length !== 1 || auth.length !== credential.length ||
        !timingSafeEqual(auth, credential)) return failResponse(res, 401);
    if (req.headersDistinct['content-type']?.length !== 1 ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
        req.headers['content-encoding']) return failResponse(res, 415);
    if (Number(req.headers['content-length']) > bodyLimit) return failResponse(res, 413);
    if (cleanupFailed || shutdownSignal?.aborted) return failResponse(res, 503);
    if (busy) return failResponse(res, 429);
    busy = true;
    const controller = new AbortController();
    const signals = [controller.signal, AbortSignal.timeout(timeoutMs)];
    if (shutdownSignal) signals.push(shutdownSignal);
    const signal = AbortSignal.any(signals);
    const disconnect = () => { if (!res.writableFinished) controller.abort(); };
    res.once('close', disconnect);
    let directory;
    let file;
    let failure;
    let input;
    let diagnostic;
    let retry;
    let stage = 'request';
    const started = performance.now();
    try {
      input = await readAcquisitionRequest(req, signal, section);
      if (activeCheck) {
        activeCheck.controller.abort();
        await activeCheck.done;
        if (cleanupFailed) throw new RequestFailure(503);
        signal.throwIfAborted();
      }
      stage = 'scratch';
      directory = await mkdtemp(join(scratchRoot, 'moses-guest-'));
      stage = 'acquire';
      let artifact;
      if (section) {
        artifact = await acquireSection(input, directory, config, signal);
      } else {
        const path = join(directory, 'audio');
        file = await open(path, 'wx+', 0o600);
        try {
          artifact = { path, ...await acquire(input.videoId, file, directory, config, signal) };
        } catch (error) {
          // Only repeat a completed guest download attempt. Keep the original
          // deadline and slot, and never append to the first attempt's bytes.
          const detail = error.diagnostic;
          if (!(error instanceof GuestToolExited) || signal.aborted ||
              detail.reason !== 'upstream_http' ||
              ![403, 500, 502, 503, 504].includes(detail.upstreamStatus)) throw error;
          await file.close();
          file = undefined;
          await rm(path);
          await delay(1000, undefined, { signal });
          file = await open(path, 'wx+', 0o600);
          retry = detail;
          artifact = { path, ...await acquire(input.videoId, file, directory, config, signal) };
        }
      }
      const { path, size, digest } = artifact;
      stage = 'validate';
      await validateAudio(path, directory, ffprobePath, signal, input.durationSeconds);
      stage = 'transfer';
      signal.throwIfAborted();
      res.writeHead(200, {
        'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream',
        'Content-Length': size, 'X-Content-SHA256': digest,
        ...(section && { 'X-Section-Start-Seconds': String(input.startSeconds), 'X-Section-Duration-Seconds': String(input.durationSeconds) }),
      });
      await pipeline(createReadStream(path), res, { signal });
    } catch (error) {
      if (error instanceof GroupCleanupFailure) {
        cleanupFailed = true;
        console.error('Guest subprocess cleanup failed');
      }
      diagnostic = error.diagnostic;
      // A distinct client-visible response survives gateway-generated 5xx pages.
      // Keep the existing section refusal semantics for signed recovery calls.
      failure = signal.reason?.name === 'TimeoutError' ? 504
        : !section && !signal.aborted && error instanceof GuestToolExited && diagnostic?.reason === 'format_unavailable'
          ? 425 : error.status ?? 502;
    } finally {
      res.off('close', disconnect);
      try {
        await file?.close();
        if (directory) await rm(directory, { recursive: true, force: true });
      } catch {
        cleanupFailed = true;
        failure = 503;
        console.error('Guest scratch cleanup failed');
      }
      busy = false;
    }
    if (failure === 422 && signal.aborted) {
      failure = signal.reason?.name === 'TimeoutError' ? 504 : 503;
    }
    if (input) {
      const event = {
        event: 'moses_guest_audio', videoId: input.videoId, scope: section ? 'section' : 'whole',
        status: failure ?? 200, stage: failure ? stage : 'complete', elapsedMs: Math.round(performance.now() - started),
        reason: failure === 504 ? 'timeout' : signal.aborted ? 'cancelled' : undefined,
        retry, ...diagnostic,
      };
      if (failure) console.error(JSON.stringify(event));
      else console.info(JSON.stringify(event));
    }
    if (failure) failResponse(res, failure);
  });
  const stopChecks = () => {
    clearTimeout(timer);
    activeCheck?.controller.abort();
  };
  server.once('listening', () => schedule(0));
  server.once('close', stopChecks);
  shutdownSignal?.addEventListener('abort', stopChecks, { once: true });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = Number(process.env.MOSES_GUEST_PORT ?? 8791);
    if (!boundedInteger(port, 65_535)) throw new Error();
    const shutdown = new AbortController();
    const ffprobePath = process.env.MOSES_GUEST_FFPROBE_PATH;
    const server = createGuestAudioServer({
      token: process.env.MOSES_GUEST_TOKEN,
      canaryVideoId: process.env.MOSES_GUEST_CANARY_VIDEO_ID ?? 'jNQXAC9IVRw',
      ytDlpPath: process.env.MOSES_GUEST_YTDLP_PATH,
      ffprobePath,
      ffmpegPath: process.env.MOSES_GUEST_FFMPEG_PATH ?? (ffprobePath && join(dirname(ffprobePath), 'ffmpeg')),
      scratchRoot: process.env.MOSES_GUEST_SCRATCH_ROOT,
      shutdownSignal: shutdown.signal,
    });
    function stop() {
      shutdown.abort();
      server.close();
      server.closeAllConnections();
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    server.listen(port, '127.0.0.1');
  } catch {
    console.error('Invalid guest acquisition configuration');
    process.exitCode = 1;
  }
}
