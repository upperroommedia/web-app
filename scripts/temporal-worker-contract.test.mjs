import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { checkWorkerContract, compareWorkerTrees, verifyTree } from './temporal-worker-contract.mjs';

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
     declare function defineSignal<T extends unknown[] = []>(name: string): T;
     ${messages}
     const a = proxyActivities<{ ${calls} ${filler.map((n) => n + '(ref: Ref): Promise<void>;').join(' ')} }>({});
     ${workflows.map((name) => `export async function ${name}(ref: Ref) { await a.step0(ref); }`).join('\n')}`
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
  assert.deepEqual(forward({}), { checked: 25, workflowTypes: [], activities: [], messages: [] });
  const added = compareWorkerTrees(
    original,
    tree({
      calls: 'syncSearchDocument(ref: Ref): Promise<unknown>; rebuildSearch(ref: Ref): Promise<void>;',
      workflows: ['SearchDocument', 'SearchBackfill', 'SearchRebuild'],
      sync: 'syncSearchDocument(ref: Ref, page?: number): Promise<{ state: "done" | "again" }> { throw 0; }, async rebuildSearch(ref: Ref) {}',
    })
  );
  assert.deepEqual(added.forward, { checked: 25, workflowTypes: [], activities: [], messages: [] });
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
test('an unresolved import is refused instead of being treated as compatible', () => {
  assert.throws(() => forward({ extra: "import type { Missing } from './missing';" }), /Build the workspace packages/);
});
test('acceptance names one exact difference and can never cover a removed activity', () => {
  const [from, to] = ['a'.repeat(40), 'b'.repeat(40)];
  const check = (forward, accepted) =>
    checkWorkerContract({
      from, to, accepted, fromRoot: 'x', toRoot: 'y', verify() {},
      compareTrees: () => ({ forward: { checked: 25, workflowTypes: [], activities: [], messages: [], ...forward }, backward: { workflowTypes: [], activities: [] } }),
    });
  const changed = { activities: [{ queue: 'urm-search', name: 'sync', reason: 'an input was removed' }] };
  const gap = 'activity:urm-search/sync:an input was removed';
  assert.throws(() => check(changed), /WORKER_CONTRACT_INCOMPATIBLE/);
  assert.match(check(changed, [gap]).digest, /^[a-f0-9]{64}$/);
  assert.throws(() => check({}, [gap]), /no longer exists/);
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
