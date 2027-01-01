/** The program of a request worker, with the real reporting code and a local Sentry. */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

jest.mock('@temporalio/worker', () => ({ Runtime: { install: jest.fn() }, DefaultLogger: class {} }));
const program = readFileSync(resolve(__dirname, '../../../../ops/temporal/request-workers/service.cjs'), 'utf8');
const buildId = 'b'.repeat(40);
const image = 'worker@sha256:' + '1'.repeat(64);
const account = 'controls@urm-app.iam.gserviceaccount.com';
const group = 'urm-http-controls-' + buildId.slice(0, 12);
const servers: Server[] = [];
const originalDsn = process.env.TEMPORAL_SENTRY_DSN;
const listen = async (server: Server) => {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
};
beforeEach(() => jest.resetModules());
afterEach(async () => {
  const sentry = await import('@sentry/node');
  await sentry.close(100);
  sentry.getCurrentScope().setClient(undefined);
  if (originalDsn === undefined) delete process.env.TEMPORAL_SENTRY_DSN;
  else process.env.TEMPORAL_SENTRY_DSN = originalDsn;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  jest.restoreAllMocks();
});

/** Everything around the program is a stand-in, so a check passes unless reporting stops it. */
async function start(dsn: string | undefined, options: { broken?: boolean; gateFails?: boolean } = {}) {
  if (dsn === undefined) delete process.env.TEMPORAL_SENTRY_DSN;
  else process.env.TEMPORAL_SENTRY_DSN = dsn;
  const events: any[] = [];
  const closable = { close: async () => undefined };
  const modules: Record<string, unknown> = {
    config: {
      loadRuntimeConfig: () => ({
        projectId: 'urm-app',
        namespace: 'urm-app.qwejt',
        hosting: 'cloud-run',
        buildId,
        queues: ['urm-controls'],
      }),
      assertRuntimeNamespace: () => undefined,
    },
    activities: {
      createRuntimeActivities: () => ({
        db: {
          doc: (path: string) => path,
          runTransaction: async () => {
            if (options.gateFails) throw new Error('private detail');
          },
        },
        queues: {},
      }),
    },
    'provider-sandbox-readiness': { verifyProviderSandboxReadiness: async () => undefined },
    'queue-polling': { queuePollsWorkflows: () => false },
  };
  const load = (name: string): unknown => {
    if (name.endsWith('/observability')) {
      if (options.broken) throw new Error('no reporting code');
      return require('./observability');
    }
    if (name.startsWith('./lib/')) return modules[name.split('/').at(-1) as string];
    if (name === '@temporalio/worker') return { NativeConnection: { connect: async () => closable } };
    if (name === '@temporalio/client')
      return {
        Connection: { connect: async () => closable },
        Client: class {
          workflowService = { describeNamespace: async () => ({}) };
        },
      };
    if (name === '@temporalio/common' || name.endsWith('/firebaseAdmin')) return {};
    if (name.endsWith('/firebaseAdminOwnership'))
      return {
        getSharedFirebaseAppOwnership: () => ({
          isRegistered: () => true,
          app: { name: '[DEFAULT]', options: { projectId: 'urm-app' } },
        }),
      };
    throw new Error('Unexpected module ' + name);
  };
  const metadata: Record<string, string> = {
    'project/project-id': 'urm-app',
    'project/numeric-project-id': '747878690617',
    'instance/service-accounts/default/email': account,
    'instance/id': '1',
    'instance/service-accounts/default/token': '{"access_token":"t"}',
  };
  const fetch = async (url: string) => {
    const path = url.split('/computeMetadata/v1/')[1];
    if (path)
      return { ok: true, headers: new Map([['metadata-flavor', 'Google']]), text: async () => metadata[path] };
    return {
      ok: true,
      json: async () => ({
        name: url.split('/v2/')[1],
        uid: 'u',
        serviceAccount: account,
        containers: [{ name: 'worker', image, env: [{ name: 'TEMPORAL_BUILD_ID', value: buildId }] }],
      }),
    };
  };
  let server: Server | undefined;
  const env = {
    FIREBASE_PROJECT_ID: 'urm-app',
    NODE_ENV: 'production',
    TEMPORAL_TASK_QUEUES: 'urm-controls',
    TEMPORAL_BUILD_ID: buildId,
    TEMPORAL_WORKER_IMAGE: image,
    TEMPORAL_CLOUD_RUN_SERVICE_ACCOUNT: account,
    K_SERVICE: group,
    K_REVISION: group + '-00001',
    REQUEST_ENABLED: options.gateFails ? 'true' : 'false',
  };
  runInNewContext(program, {
    process: { env, once: () => undefined },
    console: { log: (line: string) => events.push(JSON.parse(line)) },
    fetch,
    AbortSignal,
    require: (name: string) => {
      if (name === 'node:module') return { createRequire: () => load };
      if (name === 'node:http')
        return {
          createServer: (handler: any) => {
            server = createServer(handler);
            return { listen: () => undefined, close: () => undefined };
          },
        };
      return jest.requireActual(name);
    },
  });
  const port = await listen(server as Server);
  const post = async (path: string) =>
    (await globalThis.fetch('http://127.0.0.1:' + port + path, { method: 'POST' })).status;
  return { post, events, reporting: () => events.find((e) => e.stage.startsWith('reporting')) };
}

test.each([
  ['no DSN', undefined, false],
  ['an empty DSN', ' \n', false],
  ['text that is not a DSN', 'a private value', false],
  ['a DSN without a project', 'https://key@example.invalid/', false],
  ['a DSN that nothing answers', 'http://key@127.0.0.1:1/1', true],
])('a worker starts with %s', async (_, dsn, enabled) => {
  const output = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const worker = await start(dsn);
  expect(await worker.post('/check')).toBe(204);
  expect(worker.reporting()).toMatchObject({ stage: 'reporting', enabled });
  expect(worker.events.at(-1).stage).toBe('checked');
  expect(JSON.stringify([output.mock.calls, worker.events])).not.toContain('private value');
});

test('a worker starts when the reporting code itself fails', async () => {
  const worker = await start('http://key@127.0.0.1:1/1', { broken: true });
  expect(await worker.post('/check')).toBe(204);
  expect(worker.reporting().stage).toBe('reporting-unavailable');
});

test('each failed wake is reported before its response, as production and the build', async () => {
  const received: any[] = [];
  const sentry = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const zlib = jest.requireActual<typeof import('node:zlib')>('node:zlib');
      const text = (req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(body) : body).toString();
      const items = text.split('\n').filter(Boolean);
      received.push(...items.map((line) => JSON.parse(line)).filter((item) => item.exception));
      res.end('{}');
    });
  });
  const port = await listen(sentry);
  const worker = await start('http://key@127.0.0.1:' + port + '/1', { gateFails: true });
  expect(await worker.post('/wake')).toBe(503);
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    environment: 'production',
    release: buildId,
    tags: { service: 'temporal-worker', role: 'controls' },
    exception: { values: [{ value: 'TEMPORAL_REQUEST_WORKER_FAILED' }] },
  });
  expect(JSON.stringify(received)).not.toContain('private detail');
  // Reporting stays on for the next batch of the same instance.
  expect(await worker.post('/wake')).toBe(503);
  expect(received).toHaveLength(2);
});
