import { msToNumber } from '@temporalio/common/lib/time';
import type { WorkflowInterceptorsFactory } from '@temporalio/workflow';

/**
 * Workflow interceptor for tests: how long an activity may wait or run passes 600 times faster, so
 * ten minutes takes a second on a real server. The time-skipping server cannot be used for this,
 * because its clock stands still while an activity waits for a worker.
 */
export const interceptors: WorkflowInterceptorsFactory = () => ({
  outbound: [
    {
      async scheduleActivity(input, next) {
        const { scheduleToStartTimeout, scheduleToCloseTimeout, ...options } = input.options;
        return next({
          ...input,
          options: {
            ...options,
            ...(scheduleToStartTimeout && { scheduleToStartTimeout: msToNumber(scheduleToStartTimeout) / 600 }),
            ...(scheduleToCloseTimeout && { scheduleToCloseTimeout: msToNumber(scheduleToCloseTimeout) / 600 }),
          },
        });
      },
    },
  ],
});
