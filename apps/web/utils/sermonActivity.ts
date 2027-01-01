import { isDurableJobTerminal, providerWaitText, type DurableJob } from '@upperroom/contracts/temporal';
import { uploadStatus, type Sermon } from '../types/SermonTypes';

const TRACKED_KINDS = new Set(['upload.create', 'audio.process', 'sermon.publish', 'sermon.unpublish']);
const COMPLETION_GRACE = 5 * 60_000;
const REVIEW_WINDOW = 24 * 60 * 60_000;

/** The search index can finish before audio or publishing. Follow the actor's
 * work across that boundary, including the gap before an automatic publish is admitted. */
export function trackedSermons(jobs: readonly DurableJob[], uid: string | undefined, now: number) {
  const seen = new Set<string>();
  const ids: string[] = [];
  let nextExpiry = Infinity;
  if (!uid) return { ids, nextExpiry };
  for (const job of [...jobs].sort((a, b) => b.createdAt - a.createdAt || b.revision - a.revision)) {
    const { entity, state } = job;
    if (
      job.requestedBy !== uid ||
      entity.type !== 'sermon' ||
      !TRACKED_KINDS.has(job.kind) ||
      !entity.id ||
      entity.id.includes('/') ||
      seen.has(entity.id)
    )
      continue;
    seen.add(entity.id);
    if (state === 'cancelled' || state === 'superseded') continue;
    const expiry =
      state === 'succeeded'
        ? job.updatedAt + COMPLETION_GRACE
        : state === 'failed' || state === 'needs_attention'
        ? job.updatedAt + REVIEW_WINDOW
        : Infinity;
    if (now >= expiry) continue;
    ids.push(entity.id);
    nextExpiry = Math.min(expiry, nextExpiry);
    if (ids.length === 5) break;
  }
  return { ids, nextExpiry };
}

// A disappearing document can precede provider cleanup. Success requires a
// server-confirmed job, and a submitted request must follow its exact receipt.
export function sermonDeletionStatus(
  jobs: readonly DurableJob[],
  sermonId: string,
  stale: boolean,
  request?: { jobId: string; uid: string }
) {
  const deletions = jobs.filter(
    (job) => job.kind === 'sermon.delete' && job.entity.type === 'sermon' && job.entity.id === sermonId
  );
  const job = request
    ? deletions.find((item) => item.jobId === request.jobId && item.requestedBy === request.uid)
    : deletions.find((item) => !isDurableJobTerminal(item.state)) ?? deletions[0];
  if (!job && !request) return;
  if (!job || stale) {
    if (!request && job && isDurableJobTerminal(job.state)) return;
    return {
      label: 'Checking deletion status…',
      detail: 'Please don’t submit another request.',
      busy: false,
      warning: true,
      blocked: true,
    };
  }
  if (job.state === 'succeeded')
    return { label: 'Sermon deleted', detail: 'Deletion is complete.', busy: false, warning: false, blocked: true };
  if (isDurableJobTerminal(job.state)) {
    if (!request) return;
    return {
      label: job.state === 'failed' ? 'Deletion failed' : 'Deletion stopped',
      detail: 'Check the sermon before trying again.',
      busy: false,
      warning: true,
      blocked: false,
    };
  }
  if (job.state === 'needs_attention' || job.state === 'waiting_for_auth')
    return {
      label: 'Deletion needs review',
      detail: 'Ask an administrator to check the request before trying again.',
      busy: false,
      warning: true,
      blocked: true,
    };
  const label =
    job.state === 'queued'
      ? 'Deletion queued'
      : job.state === 'cancel_requested'
      ? 'Stopping deletion…'
      : job.state === 'retrying'
      ? 'Retrying deletion…'
      : 'Deleting sermon…';
  return { label, detail: 'You can leave this page.', busy: true, warning: false, blocked: true };
}

export function publishingJob(jobs: readonly DurableJob[], sermon: Sermon) {
  const publication = jobs.filter(
    (job) =>
      job.entity.type === 'sermon' &&
      job.entity.id === sermon.id &&
      (job.kind === 'sermon.publish' || job.kind === 'sermon.unpublish')
  );
  const ref = sermon.activeDurableJobs?.publishing;
  // Job and sermon listeners advance independently. A later generation in the
  // same publishing scope supersedes the referenced job even if it just finished.
  const referenced = ref && publication.find((job) => job.jobId === ref.jobId && job.projectId === ref.projectId);
  if (referenced) {
    let latest = referenced;
    for (const job of publication) {
      if (job.projectId === referenced.projectId && job.generation > latest.generation) latest = job;
    }
    return latest;
  }
  return publication.find((job) => !isDurableJobTerminal(job.state)) ?? publication[0];
}

export function publicationStatus(sermon: Sermon, job: DurableJob | undefined, stale: boolean) {
  const active = job && !isDurableJobTerminal(job.state);
  const automatic = sermon.automaticPublication;
  if (!active && !automatic && job?.state !== 'failed') return undefined;
  if (stale)
    return {
      label: 'Checking publishing status…',
      detail: 'Reconnecting to live updates.',
      warning: false,
      busy: false,
      uncertainLists: false,
    };
  const unpublish = job?.kind === 'sermon.unpublish';
  const verb = unpublish ? 'Unpublishing' : 'Publishing';
  const count = sermon.numberOfListsUploadedTo ?? 0;
  const total = sermon.numberOfLists ?? 0;
  const progress = [
    total ? `${count} of ${total} lists confirmed` : '',
    sermon.status.soundCloud === uploadStatus.UPLOADED ? 'SoundCloud confirmed' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const steps = job?.steps.filter((s) => ['running', 'waiting', 'retrying'].includes(s.state)) ?? [];
  const lists = steps.some((s) => s.id === 'lists') || job?.attention?.stepId === 'lists';
  const warning = Boolean(
    automatic === 'review' || (job && ['needs_attention', 'waiting_for_auth', 'failed'].includes(job.state))
  );
  const uncertainLists = Boolean(warning && lists && !unpublish && count < total);
  let label = verb + '…';
  let hint = 'You can leave this page.';
  if (automatic === 'review' && !active) {
    label = 'Automatic publishing needs review';
    hint = 'Check the selected destinations before publishing manually.';
  } else if (warning) {
    label = lists ? 'List publishing needs review' : 'Needs attention · ' + verb;
    hint =
      job?.state === 'waiting_for_auth'
        ? 'Reconnect the requested account to continue.'
        : 'Ask an administrator to check the unconfirmed changes before trying again.';
  } else if (job?.state === 'cancel_requested') label = 'Stopping ' + verb.toLowerCase() + '…';
  else if (job?.state === 'retrying' && job.error?.code === 'PUBLISHING_LIST_RESOURCE_BUSY') {
    label = 'Waiting for a shared list…';
    hint = 'Another task is using this list. We’ll retry automatically. You can leave this page.';
  } else if (
    job?.state === 'retrying' &&
    job.error?.code === 'PUBLISHING_PROVIDER_WAITING' &&
    (job.error.provider === 'subsplash' || job.error.provider === 'soundcloud')
  ) {
    const text = providerWaitText(job.error.provider);
    label = text.label;
    hint = `${text.detail} You can leave this page.`;
  } else if (job?.state === 'retrying') label = 'Retrying ' + verb.toLowerCase() + '…';
  else if (job?.state === 'reconciling') label = 'Verifying changes…';
  else if (!active || job.state === 'queued') label = verb + ' queued';
  else if (lists) label = unpublish ? 'Removing from lists…' : 'Publishing to lists…';
  else if (steps.some((s) => s.id === 'series')) label = 'Updating series…';
  else if (steps.some((s) => s.id === 'projection')) label = 'Verifying changes…';
  else if (steps.some((s) => s.id === 'soundcloud-track' || s.id === 'subsplash-media')) {
    const providers = [
      steps.some((s) => s.id === 'subsplash-media') ? 'Subsplash' : '',
      steps.some((s) => s.id === 'soundcloud-track') ? 'SoundCloud' : '',
    ].filter(Boolean);
    label = verb + (unpublish ? ' from ' : ' to ') + providers.join(' and ') + '…';
  }
  return { label, detail: [progress, hint].filter(Boolean).join('. '), warning, busy: !warning, uncertainLists };
}
