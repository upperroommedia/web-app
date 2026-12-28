import { assert, choice, host, test } from '@anomaly/tear/mbt';
import type { DurableJob } from '@upperroom/contracts/temporal';
import { createSermon } from '../../types/Sermon';
import { publicationStatus, publishingJob } from '../../utils/sermonActivity';

const previous: DurableJob = {
  schemaVersion: 1,
  generation: 1,
  revision: 2,
  jobId: 'old',
  projectId: 'test',
  workflowId: 'old',
  requestId: 'old',
  requestedBy: 'me',
  state: 'succeeded',
  kind: 'sermon.publish',
  createdAt: 1,
  updatedAt: 2,
  actions: [],
  steps: [],
  entity: { type: 'sermon', id: 's' },
};
const current: DurableJob = {
  ...previous,
  jobId: 'new',
  workflowId: 'new',
  requestId: 'new',
  generation: 2,
  revision: 1,
  createdAt: 3,
  updatedAt: 3,
  kind: 'sermon.unpublish',
  state: 'running',
};
type Action = { op: 'jobsArrive' | 'sermonArrives' };
type View = { pointer: DurableJob; jobs: DurableJob[] };
const view = host<View, Action, null, boolean>({
  open: () => ({ pointer: previous, jobs: [previous] }),
  act(v, a) {
    if (a.op === 'jobsArrive') v.jobs = [current, previous];
    else v.pointer = current;
    return null;
  },
  observe({ pointer, jobs }) {
    const { jobId, generation, projectId } = pointer;
    const sermon = {
      ...createSermon({ id: 's' }),
      activeDurableJobs: { publishing: { jobId, generation, projectId } },
    };
    const selected = publishingJob(jobs, sermon);
    return !jobs.includes(current) || Boolean(publicationStatus(sermon, selected, false)?.busy);
  },
});
export default test<Action, undefined, { view: typeof view }>({
  id: 'publication',
  maxSteps: 4,
  hosts: { view },
  choices: () => [choice<Action>({ op: 'jobsArrive' }), choice<Action>({ op: 'sermonArrives' })],
  act(w, a) {
    w.hosts.view.send(a);
  },
  check(w) {
    assert(w.snapshots.view, 'running-unpublish-visible');
  },
});
