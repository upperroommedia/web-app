/** A diagnostic probe never grants dispatch authority. The worker also checks the immutable release receipt. */
export function matchesMosesRendererHealth(
  value: unknown,
  challenge: string,
  runtimeId: string,
  sentryRelease: string
): boolean {
  if (!value || typeof value !== 'object') return false;
  const health = value as Record<string, unknown>;
  return (
    health.ok === true &&
    health.service === 'process-audio' &&
    health.releaseChallenge === challenge &&
    health.temporalYouTubeRenderMode === 'enabled' &&
    health.temporalYouTubeRenderTarget === 'moses' &&
    health.temporalYouTubeRenderPinProtocol === 1 &&
    health.temporalYouTubeGuestOnly === true &&
    health.temporalYouTubeRuntimeId === runtimeId &&
    health.sentryEnabled === true &&
    health.sentryEnvironment === 'staging' &&
    health.sentryRelease === sentryRelease
  );
}
