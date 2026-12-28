import { assert, choice, host, test } from '@anomaly/tear/mbt';
import type { DurableJob } from '@upperroom/contracts/temporal';
import { JobRegistry, type JobObserver } from '../../context/jobs/jobRegistry';
import { publishingJob } from '../../utils/sermonActivity';
import type { Sermon } from '../../types/SermonTypes';

const entity = { type: 'sermon', id: 's' } as const;
function job(kind: DurableJob['kind'], createdAt: number, state: DurableJob['state']): DurableJob {
  return {
    schemaVersion: 1,
    generation: 1,
    revision: 1,
    jobId: kind,
    projectId: 'test',
    workflowId: kind,
    requestId: kind,
    requestedBy: 'me',
    state,
    kind,
    createdAt,
    updatedAt: createdAt,
    actions: [],
    steps: [],
    entity,
  };
}
const upload = job('upload.create', 1, 'succeeded');
const audio = job('audio.process', 2, 'succeeded');
const publish = job('sermon.publish', 3, 'running');
type Action = { op: 'server' | 'emptyCache' | 'partialCache' };
type Feed = { registry: JobRegistry; emit: JobObserver };
const feed = host<Feed, Action, null, boolean>({
  open() {
    const registry = new JobRegistry();
    let emit!: JobObserver;
    registry.subscribe(
      'mine',
      (next) => {
        emit = next;
        return () => {};
      },
      () => {}
    );
    return { registry, emit };
  },
  act({ emit }, a) {
    if (a.op === 'server') emit([publish, audio, upload], false);
    else emit(a.op === 'emptyCache' ? [] : [upload], true);
    return null;
  },
  observe({ registry }) {
    const { jobs } = registry.entitySnapshot('mine', entity);
    return publishingJob(jobs, { id: entity.id } as Sermon)?.jobId === publish.jobId;
  },
});
export default test<Action, { confirmed: boolean }, { feed: typeof feed }>({
  id: 'handoff',
  maxSteps: 10,
  hosts: { feed },
  state: () => ({ confirmed: false }),
  choices: () => [
    choice<Action>({ op: 'server' }),
    choice<Action>({ op: 'emptyCache' }),
    choice<Action>({ op: 'partialCache' }),
  ],
  act(w, a) {
    if (a.op === 'server') w.state.confirmed = true;
    w.hosts.feed.send(a);
  },
  check(w) {
    assert(!w.state.confirmed || w.snapshots.feed, 'cache-cannot-erase-confirmed-publish');
  },
});
