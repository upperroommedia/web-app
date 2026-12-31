// Runs a router exactly as Cloud Run does: the program text from the service's
// arguments with the service's variables. Only what it reaches outside is replaced.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
/** @param docs what Firestore answers, as `collection/id` with its REST fields.
 * @returns the HTTP status, and the URLs that the router asked Cloud Tasks to call. */
export async function callRouter({ container, account, service, path = '/reconcile', headers = {}, docs = {} }) {
  assert.deepEqual(container.command ?? ['node'], ['node']);
  assert.equal(container.args[0], '-e');
  const env = Object.fromEntries(container.env.map((e) => [e.name, e.value]));
  const tasks = [];
  let handler;
  const outside = {
    'node:http': { createServer: (h) => ((handler = h), { listen() {} }) },
    'node:fs': { readFileSync: (file) => (assert.equal(file, '/run/temporal-cloud/api-key'), 'key') },
    'node:module': {
      createRequire: () => () => ({
        Connection: { connect: async () => ({ workflowService: service, withDeadline: (_, call) => call(), close: async () => {} }) },
      }),
    },
  };
  const main = {};
  const load = Object.assign((id) => outside[id] ?? require(id), { main });
  const answer = (body) => new Response(body, { headers: { 'metadata-flavor': 'Google' } });
  const fetch = async (url, options) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === 'firestore.googleapis.com') return answer(JSON.stringify({ fields: docs[pathname.split('/documents/')[1]] ?? assert.fail(url) }));
    if (hostname === 'metadata.google.internal') return answer(pathname.endsWith('/email') ? account : JSON.stringify({ access_token: 'token' }));
    assert.equal(hostname, 'cloudtasks.googleapis.com', url);
    tasks.push(JSON.parse(options.body).task.httpRequest.url);
    return answer('{}');
  };
  const quiet = { log() {}, error() {} };
  new Function('require', 'module', 'exports', 'process', 'fetch', 'console', container.args[1])(load, main, {}, { ...process, env }, fetch, quiet);
  const status = await new Promise((done) => {
    const res = { writeHead: (code) => ((res.code = code), res), end: () => done(res.code) };
    handler({ method: 'POST', url: path, headers, resume() {} }, res);
  });
  return { status, tasks };
}
