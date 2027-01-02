/** Why the search kit may not be deployed now, or undefined. Outside a controlled release both
 * environments need the same: nothing is paused, and Temporal owns search. */
export function searchDeploymentBlocker(control) {
  const search = control?.domains?.search;
  if (!control?.releaseId) return 'no release is recorded';
  if (search?.owner !== 'temporal') return 'Temporal does not own search';
  if (control.admission !== 'open' || search.admission !== 'open') return 'admission is paused';
  return undefined;
}

/** Explicit scope proof before including staging search in environment materialization. Without
 * a release, the deployment lock also proves that the recorded release is complete. */
export function assertStagingSearchEnvironmentRelease({ project, release, control, commit }) {
  if (project === 'urm-app-staging' && !release && !searchDeploymentBlocker(control)) return;
  const initial =
    release?.mode === 'initial-cutover' && release.domains?.length === 1 && release.domains[0] === 'search';
  const upgrade =
    release?.mode === 'durable-upgrade' &&
    release.domains?.includes('search') &&
    release.domains.every((domain) => control?.domains?.[domain]?.owner === 'temporal');
  if (
    project !== 'urm-app-staging' ||
    release?.projectId !== project ||
    release.environment !== 'staging' ||
    (!initial && !upgrade) ||
    release.compatibilityCommit !== commit ||
    release.releaseId !== control?.releaseId ||
    !['legacy', 'temporal'].includes(control.domains?.search?.owner)
  )
    throw new Error('Staging search environment opt-in requires the exact active reviewed search-only release');
}
