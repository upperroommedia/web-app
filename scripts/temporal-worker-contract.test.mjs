import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { assertAcceptedUsed, checkWorkerContract, compareWorkerTrees, verifyTree } from './temporal-worker-contract.mjs';

const base = mkdtempSync(join(tmpdir(), 'worker-contract-'));
after(() => rmSync(base, { recursive: true, force: true }));
let count = 0;
// A small tree with the same three shapes as the worker: exported workflows,
// typed activity proxies, and one factory for each queue.
function tree({
  sync = 'syncSearchDocument(ref: Ref, page?: number): Promise<{ state: "done" | "again" }> { throw 0; }',
  calls = 'syncSearchDocument(ref: Ref): Promise<unknown>; ',
  workflows = ['SearchDocument', 'SearchBackfill'],
  searchFactory,
  extra = '',
  messages = '',
  queue = "'urm-search'",
  rule = "test ? queue : 'urm-controls'",
  input = 'ref: Ref',
} = {}) {
  const root = join(base, String(count++));
  const put = (path, text) => {
    const file = join(root, 'apps/temporal-worker', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const filler = Array.from({ length: 24 }, (_, i) => 'step' + i);
  put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'es2022', module: 'commonjs', strict: true, types: [] } }));
  put(
    'src/workflows/index.ts',
    `declare function proxyActivities<T>(options: object): T;
     interface Ref { jobId: string }
     interface Continuation { cleanupOnly?: true; certificateId?: string }
     function routineQueue(test: boolean, queue: string) { return ${rule}; }
     declare function defineSignal<T extends unknown[] = []>(name: string): T;
     ${messages}
     const a = proxyActivities<{ ${calls} ${filler.map((n) => n + '(ref: Ref): Promise<void>;').join(' ')} }>({ taskQueue: ${queue} });
     ${workflows.map((name) => `export async function ${name}(${input}) { await a.step0(ref); }`).join('\n')}`
  );
  put(
    'src/runtime/activities.ts',
    `interface Ref { jobId: string }
     ${extra}
     export function createRuntimeActivities(staging: boolean) {
       const factories = {
         'urm-controls': () => ({ ${filler.map((n) => `async ${n}(ref: Ref) {}`).join(', ')} }),
         'urm-email': () => ({}), 'urm-images': () => ({}), 'urm-media': () => ({}), 'urm-orchestration': () => ({}),
         'urm-search': ${searchFactory ?? `() => ({ async ${sync} })`},
       };
       return factories;
     }`
  );
  return root;
}
const original = tree();
const forward = (options) => compareWorkerTrees(original, tree(options)).forward;

test('an unchanged worker, or one that only adds work, stays compatible', () => {
  const clean = { checked: 25, workflowTypes: [], activities: [], messages: [], changes: [], opaque: [] };
  assert.deepEqual(forward({}), clean);
  const added = compareWorkerTrees(
    original,
    tree({
      calls: 'syncSearchDocument(ref: Ref): Promise<unknown>; rebuildSearch(ref: Ref): Promise<void>;',
      workflows: ['SearchDocument', 'SearchBackfill', 'SearchRebuild'],
      sync: 'syncSearchDocument(ref: Ref, page?: number): Promise<{ state: "done" | "again" }> { throw 0; }, async rebuildSearch(ref: Ref) {}',
    })
  );
  assert.deepEqual(added.forward, clean);
  // The same comparison names what a run on the new build would miss after a rollback.
  assert.deepEqual(added.backward.workflowTypes, ['SearchRebuild']);
  assert.deepEqual(added.backward.activities, [{ queue: 'urm-search', name: 'rebuildSearch', reason: 'removed' }]);
});
test('removing something that the old workflows can still call is refused', () => {
  assert.deepEqual(forward({ sync: 'other(ref: Ref) {}' }).activities, [
    { queue: 'urm-search', name: 'syncSearchDocument', reason: 'removed' },
  ]);
  assert.deepEqual(forward({ workflows: ['SearchDocument'] }).workflowTypes, ['SearchBackfill']);
  // Present on one branch only is not a guarantee.
  assert.equal(
    forward({ searchFactory: '() => (staging ? { async syncSearchDocument(ref: Ref) {} } : {})' }).activities[0].reason,
    'removed'
  );
});
test('an activity that no old workflow calls can be removed one release later', () => {
  const uncalled = tree({ calls: '' });
  assert.deepEqual(compareWorkerTrees(uncalled, tree({ calls: '', sync: 'other(ref: Ref) {}' })).forward.activities, []);
});
test('incompatible inputs and results are refused', () => {
  const reason = (sync) => forward({ sync }).activities[0]?.reason;
  const result = 'Promise<{ state: "done" | "again" }>';
  assert.match(reason(`syncSearchDocument(ref: Ref, page: number): ${result} { throw 0; }`), /became required/);
  assert.match(reason(`syncSearchDocument(ref: Ref & { indexId: string }): ${result} { throw 0; }`), /no longer accepts/);
  assert.match(reason(`syncSearchDocument(ref: Ref, page?: number): Promise<{ state: "done" | "skipped" }> { throw 0; }`), /result/);
  assert.match(reason(`syncSearchDocument(ref: Ref, page?: number): Promise<any> { throw 0; }`), /no checkable type/);
  assert.match(reason(`syncSearchDocument(ref: Ref): ${result} { throw 0; }`), /removed/);
  // Accepting more, or returning less, cannot surprise an old workflow.
  assert.equal(reason(`syncSearchDocument(ref: { jobId?: string }, page?: number, limit?: number): Promise<{ state: "done" }> { throw 0; }`), undefined);
});
test('a signal that another build can still send, or receive, keeps its name and type', () => {
  const before = tree({ messages: "export const done = defineSignal<[{ jobId: string }]>('media.completed');" });
  const gaps = (messages) => compareWorkerTrees(before, tree({ messages })).forward.messages;
  assert.deepEqual(gaps("export const other = defineSignal<[{ jobId: string }]>('media.completed'); defineSignal('new.one');"), []);
  assert.deepEqual(gaps(''), ['signal:media.completed:removed']);
  // An added field is fine for the old receiver but missing from the old sender.
  assert.deepEqual(gaps("export const done = defineSignal<[{ jobId: string; page: number }]>('media.completed');"), [
    'signal:media.completed:changed',
  ]);
  const check = (messages, messagesOnly) =>
    checkWorkerContract({
      from: 'a'.repeat(40), to: 'b'.repeat(40), fromRoot: before, messagesOnly, verify() {},
      toRoot: tree({ messages, workflows: ['SearchDocument'] }),
    });
  // The YouTube computer calls no activity of another build, but it does send signals.
  assert.equal(check("export const done = defineSignal<[{ jobId: string }]>('media.completed');", true).scope, 'messages');
  assert.throws(() => check('', true), /media.completed:removed/);
  assert.throws(() => check('', false), /message:signal:media.completed:removed/);
});
test('a difference that types allow is still refused until it is accepted by name', () => {
  const [from, to] = ['a'.repeat(40), 'b'.repeat(40)];
  const input = 'ref: Ref, continuation: Continuation = {}';
  const before = tree({ input });
  const check = (options, accepted) => checkWorkerContract({ from, to, accepted, fromRoot: before, toRoot: tree({ input, ...options }), verify() {} });
  assert.deepEqual(check({}).accepted, []);
  const gaps = (options) => {
    try {
      check(options);
    } catch (e) {
      return e.gaps ?? assert.fail(e.stack);
    }
    return [];
  };
  const names = (options) => gaps(options).map((g) => g.replace(/:[a-f0-9]{12}$/, ''));
  const both = ['workflow:SearchBackfill:changed', 'workflow:SearchDocument:changed'];
  // An optional field that was renamed carries nothing to the next build.
  assert.deepEqual(names({ input: 'ref: Ref, continuation: { cleanupOnly?: true; certificate?: string } = {}' }), both);
  assert.deepEqual(names({ input: 'ref: Ref & { tenant: string }, continuation: Continuation = {}' }), both);
  assert.deepEqual(names({ input: 'ref: Ref' }), both);
  assert.deepEqual(names({ queue: "'urm-serch'" }), ['queues:index.ts:changed']);
  assert.deepEqual(names({ queue: "'urm-controls'" }), ['queues:index.ts:changed']);
  assert.deepEqual(names({ rule: "test ? 'urm-controls' : queue" }), ['queues:index.ts:changed']);
  assert.deepEqual(names({ sync: 'syncSearchDocument(ref: Ref, page?: number, limit?: number): Promise<{ state: "done" | "again" }> { throw 0; }' }), ['activity:urm-search/syncSearchDocument:changed']);
  assert.deepEqual(names({ sync: 'syncSearchDocument(ref: Ref, page?: number): Promise<{ state: "done" }> { throw 0; }' }), ['activity:urm-search/syncSearchDocument:changed']);
  // A field that the next workflow reads, although no registered result shows it.
  const calls = (result) => 'syncSearchDocument(ref: Ref): Promise<' + result + '>; ';
  const reads = compareWorkerTrees(tree({ calls: calls('{ state: string }') }), tree({ calls: calls('{ state: string; retryAfterMs?: number }') }));
  assert.match(reads.forward.changes.map((c) => c.name).join(), /^call:syncSearchDocument:changed:[a-f0-9]{12}$/);
  // Accepting one change says nothing about another one in the same place.
  const limit = { queue: "'urm-controls'" };
  assert.deepEqual(check(limit, gaps(limit)).accepted, gaps(limit));
  assert.throws(() => check({ queue: "'urm-serch'" }, gaps(limit)), /WORKER_CONTRACT_INCOMPATIBLE/);
});
test('a long difference is shown to its end, because a person accepts all of it', () => {
  const calls = (last) =>
    'syncSearchDocument(ref: Ref): Promise<{ ' + Array.from({ length: 40 }, (_, i) => 'field' + i + (last ? '?' : '') + ': string; ').join('') + last + '}>; ';
  const [change] = compareWorkerTrees(tree({ calls: calls('') }), tree({ calls: calls('retryAfterMs?: number ') })).forward.changes;
  assert(change.after.length > 800);
  assert.match(change.after, /field0\?.*field39\?.*retryAfterMs/s);
  assert.match(change.before, /field0:.*field39:/s);
});
test('updates and queries are compared with their results, and recursive types end', () => {
  const declare = 'declare function defineUpdate<R, A extends unknown[] = []>(name: string): R; interface Node_ { next?: Node_; value: string }';
  const at = (type) => tree({ messages: `${declare} export const u = defineUpdate<${type}>('change');` });
  const before = at('Node_, [Node_]');
  const gaps = (type) => compareWorkerTrees(before, at(type)).forward.changes.map((c) => c.name.replace(/:[a-f0-9]{12}$/, ''));
  assert.deepEqual(gaps('Node_, [Node_]'), []);
  assert.deepEqual(gaps('Node_, [Node_ & { other?: string }]'), ['message:update:change:changed']);
  assert.deepEqual(gaps('Node_ | null, [Node_]'), ['message:update:change:changed']);
});
test('a field that nothing can compare is named', () => {
  const sync = 'syncSearchDocument(ref: Ref, page?: number): Promise<{ state: "unknown"; result: unknown }> { throw 0; }';
  assert.deepEqual(compareWorkerTrees(tree({ sync }), tree({ sync })).forward.opaque, ['activity:urm-search/syncSearchDocument']);
  assert.deepEqual(compareWorkerTrees(original, original).forward.opaque, []);
});
test('an unresolved import is refused instead of being treated as compatible', () => {
  assert.throws(() => forward({ extra: "import type { Missing } from './missing';" }), /Build the workspace packages/);
});
test('build output that Git ignores cannot hide a change of its source', () => {
  const messages = "import type { Shape } from '../../../../packages/p/lib/shape'; const s = defineSignal<[Shape]>('changed');";
  const pack = (field, source = true) => {
    const root = tree({ messages });
    const put = (path, text) => {
      const file = join(root, 'packages/p', path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    // The same old output in both trees.
    put('lib/shape.d.ts', 'export interface Shape { approved?: true }');
    put('lib/shape.js', '');
    if (source) put('src/shape.ts', 'export interface Shape { ' + field + '?: true }');
    return root;
  };
  assert.deepEqual(compareWorkerTrees(pack('approved'), pack('approved')).forward.changes, []);
  const [change] = compareWorkerTrees(pack('approved'), pack('confirmed')).forward.changes;
  assert.match(change?.name ?? '', /^message:signal:changed:changed:/);
  assert.throws(() => compareWorkerTrees(pack('approved'), pack('', false)), /may be stale/);
});
test('a shared package with the same version in both trees is read from each tree', () => {
  const pack = (field, more = '') => {
    const root = tree({
      messages: `import type { Shape${more && ', Added'} } from 'shared/shape'; ${more && 'declare const added: Added;'} const s = defineSignal<[Shape]>('changed');`,
    });
    const put = (path, text) => {
      mkdirSync(join(root, 'packages/shared'), { recursive: true });
      writeFileSync(join(root, 'packages/shared', path), text);
    };
    put('package.json', JSON.stringify({ name: 'shared', version: '1.0.0' }));
    put('shape.d.ts', 'export interface Shape { stale?: true }');
    put('shape.js', '');
    put('shape.ts', 'export interface Shape { ' + field + '?: true } ' + more);
    mkdirSync(join(root, 'apps/temporal-worker/node_modules'), { recursive: true });
    symlinkSync(join(root, 'packages/shared'), join(root, 'apps/temporal-worker/node_modules/shared'));
    return root;
  };
  // An export that only the new build has.
  assert.deepEqual(compareWorkerTrees(pack('approved'), pack('approved', 'export type Added = 1;')).forward.changes, []);
  const [change] = compareWorkerTrees(pack('approved'), pack('confirmed')).forward.changes;
  assert.match(change?.name ?? '', /^message:signal:changed:changed:/);
});
test('acceptance names one exact difference and can never cover a removed activity', () => {
  const [from, to] = ['a'.repeat(40), 'b'.repeat(40)];
  const check = (forward, accepted) =>
    checkWorkerContract({
      from, to, accepted, fromRoot: 'x', toRoot: 'y', verify() {},
      compareTrees: () => ({ forward: { ...none, checked: 25, ...forward }, backward: none }),
    });
  const none = { workflowTypes: [], activities: [], messages: [], changes: [], opaque: [] };
  const gap = 'activity:urm-search/sync:changed:0123456789ab';
  const changed = { activities: [{ queue: 'urm-search', name: 'sync', reason: 'an input was removed' }], changes: [{ name: gap, before: 'old', after: 'new' }] };
  assert.throws(() => check(changed), /an input was removed\n    was: old\n    now: new/);
  assert.match(check(changed, [gap]).digest, /^[a-f0-9]{64}$/);
  assert.throws(() => check(changed, [gap.replace('0123', '3210')]), /WORKER_CONTRACT_INCOMPATIBLE/);
  // An incompatibility without a description must never be lost.
  assert.throws(() => check({ activities: changed.activities }), /no description/);
  // Two running builds can differ from the new one in different ways.
  assertAcceptedUsed([gap], [check({}), check(changed, [gap])]);
  assert.throws(() => assertAcceptedUsed([gap], [check({}, [gap])]), /no longer exists/);
  const removed = { activities: [{ queue: 'urm-search', name: 'sync', reason: 'removed' }] };
  assert.throws(() => check(removed, ['activity:urm-search/sync:removed']), /WORKER_CONTRACT_INCOMPATIBLE/);
  // The controller must still prove that nothing uses a removed workflow type.
  assert.throws(() => check({ workflowTypes: ['SearchDocument'] }), /WORKER_CONTRACT_INCOMPATIBLE/);
  const named = check({ workflowTypes: ['SearchDocument'] }, ['workflow:SearchDocument:removed']);
  assert.deepEqual(named.removedWorkflowTypes, ['SearchDocument']);
});
test('the comparison is bound to the exact, unmodified commits', () => {
  const id = 'a'.repeat(40);
  const run = (head, status) => (_, args) => (args.includes('rev-parse') ? head : status);
  verifyTree('x', id, run(id + '\n', ''));
  assert.throws(() => verifyTree('x', id, run('b'.repeat(40), '')), /not the commit/);
  assert.throws(() => verifyTree('x', id, run(id, ' M file.ts')), /local changes/);
});
