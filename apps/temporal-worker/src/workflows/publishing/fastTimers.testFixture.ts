import type { WorkflowInterceptors } from '@temporalio/workflow';
// Preserve all Activity/continuation commands. Skip only the polling delays
// used by the retry-budget and history-rotation tests.
const pollingDelay = (ms: number) =>
  ms === 30_000 || [1_000, 2_000, 4_000, 8_000, 16_000].some((base) => ms >= base && ms < base + 1_000);

export const interceptors = (): WorkflowInterceptors => ({
  outbound: [{ startTimer: (input, next) => (pollingDelay(input.durationMs) ? Promise.resolve() : next(input)) }],
});
