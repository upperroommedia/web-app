import { harmlessProviderRefusal } from '../../helpers/providerRefusal';
import type { PublishingStepResult } from './types';

/** Only an ordinary failure may become a wait. Every other classification asks for its own handling. */
const REPLACEABLE = ['PUBLISHING_TRANSIENT', 'PUBLISHING_OPERATION_FAILED', 'ENTITY_MUTATION_FAILED'];

/** The provider would not answer a read or sign-in and the job holds nothing, so waiting blocks nobody.
 * If that cannot be confirmed, the step keeps its usual short retry or review. */
export async function waitForRefusingProvider(
  error: unknown,
  code: string,
  holdsProviderItems: (() => Promise<boolean>) | undefined
): Promise<Pick<PublishingStepResult, 'waitForProvider'>> {
  const refusal = REPLACEABLE.includes(code) ? harmlessProviderRefusal(error) : undefined;
  if (!refusal || !holdsProviderItems) return {};
  const held = await holdsProviderItems().catch(() => true);
  if (held) {
    // Evidence for deciding whether an unsent claim should ever be released during a wait.
    console.warn(JSON.stringify({ event: 'provider_refused_while_holding', provider: refusal.provider }));
    return {};
  }
  return { waitForProvider: { provider: refusal.provider, retryAfterMs: refusal.retryAfterMs } };
}
