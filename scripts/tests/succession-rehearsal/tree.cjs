// Runs the code of one source tree, with only the outside provider replaced.
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');

for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST'])
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env[name] ?? '')) throw new Error('Use firebase emulators:exec: missing ' + name);

exports.openTree = (root) => {
  const from = (file) => createRequire(path.join(root, file));
  const functions = from('functions/package.json'),
    worker = from('apps/temporal-worker/package.json');
  // The provider: it accepts sign-in and reads. A change would be a second send.
  const sent = [];
  const adapter = async (config) => {
    const method = config.method.toUpperCase(),
      url = new URL(config.url);
    const id = /^\/builder\/v1\/lists\/([^/]+)$/.exec(url.pathname)?.[1];
    const answer = (data) => ({ status: 200, statusText: 'OK', headers: {}, config, data });
    if (method === 'POST' && url.pathname.includes('token')) return answer({ access_token: 'synthetic' });
    sent.push(method + ' ' + url.pathname);
    if (method === 'GET' && id) return answer({ id, app_key: '9XTSHD', title: 'After', subtitle: 'Kept' });
    if (method === 'GET' && url.pathname === '/builder/v1/list-rows') return answer({ total: 0, _embedded: { 'list-rows': [] } });
    throw new Error('Unexpected provider request ' + method + ' ' + url);
  };
  for (const load of [functions, worker]) {
    try {
      load('axios').defaults.adapter = adapter;
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  /** TypeScript sources of the same tree, for steps that a Function performs. */
  const source = (file) => {
    const ts = functions('typescript');
    require.extensions['.ts'] ??= (module, name) =>
      module._compile(
        ts.transpileModule(readFileSync(name, 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
          fileName: name,
        }).outputText,
        name
      );
    return require(path.join(root, file));
  };
  return { root, functions, worker, source, sent, built: (file) => require(path.join(root, 'apps/temporal-worker/lib/apps/temporal-worker/src', file)) };
};
