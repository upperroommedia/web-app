import { condition, patched, sleep, workflowInfo } from '@temporalio/workflow';

const CHECK_MS = 300_000;
/** Wait after a refused read, for up to an hour. A new approval or a resume ends the wait at once. A new
 * worker release doesn't wake a workflow, so look for one every five minutes. Returns the time waited. */
export async function waitAfterRefusal(waitMs: number, resumed: () => boolean): Promise<number> {
  if (!patched('publishing-repair-refusal-wake-v1')) {
    await sleep(waitMs);
    return waitMs;
  }
  const started = Date.now();
  const ended = () => resumed() || workflowInfo().targetWorkerDeploymentVersionChanged;
  for (let left = waitMs; left > 0 && !ended(); left -= CHECK_MS) await condition(ended, Math.min(left, CHECK_MS));
  return Math.min(waitMs, Date.now() - started);
}
