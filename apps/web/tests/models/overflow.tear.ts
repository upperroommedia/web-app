import { assert, choice, host, test } from '@anomaly/tear/mbt';
import { buildListOverflowChainView } from '../../utils/lists/listOverflowChainView';

type Action = { op: 'losePlacement' | 'restorePlacement' | 'loseRow' };
type Row = { id: string; title: string; position: number; physicalPlacement?: { firestoreListId: string } };
const row = (id: string, page: string, position: number): Row => ({
  id,
  title: id,
  position,
  physicalPlacement: { firestoreListId: page },
});
const chain = {
  requestedListId: 'root',
  rootListId: 'root',
  redirectListId: 'root',
  logicalCount: 2,
  canMutate: true,
  issues: [],
  nodes: ['root', 'tail'].map((name, depth) => ({
    firestoreListId: name,
    name,
    depth,
    count: 1,
    isRoot: depth === 0,
    parentFirestoreListId: depth ? 'root' : null,
    nextSubsplashListId: depth ? null : 'tail',
  })),
};

const lists = host<Row[], Action, null, ReturnType<typeof buildListOverflowChainView<Row>>>({
  open: () => [row('a', 'root', 1), row('b', 'tail', 2)],
  act(items, action) {
    if (action.op === 'loseRow') items.splice(1);
    if (action.op === 'losePlacement' && items[1]) delete items[1].physicalPlacement;
    if (action.op === 'restorePlacement') items[1] = row('b', 'tail', 2);
    return null;
  },
  observe: (root) => buildListOverflowChainView(chain, { root }),
});

export default test<Action, undefined, { lists: typeof lists }>({
  id: 'overflow',
  maxSteps: 10,
  hosts: { lists },
  choices: () => [
    choice<Action>({ op: 'losePlacement' }),
    choice<Action>({ op: 'restorePlacement' }),
    choice<Action>({ op: 'loseRow' }),
  ],
  act(w, action) {
    w.hosts.lists.send(action);
  },
  check(w) {
    const view = w.snapshots.lists;
    assert(view.items.length === chain.logicalCount || !view.canSaveOrder, 'incomplete-list-is-read-only');
    for (const node of view.nodes) {
      assert(
        node.missingMirroredCount === Math.max(0, node.physicalCount - node.localCount),
        'missing-row-count',
        JSON.stringify(node)
      );
    }
  },
});
