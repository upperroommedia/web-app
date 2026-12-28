/** Only the managed media deployment hosts the audio coordinator.
 * Its Workflow Tasks and Activities use separate SDK slots on the same pool.
 * Restored recovery workers must stay activity-only. */
export function queuePollsWorkflows(hosting: string, queue: string, projectId: string, restored = false): boolean {
  if (queue === 'urm-media')
    return !restored && hosting === 'cloud-run' && ['urm-app-staging', 'urm-app'].includes(projectId);
  return (
    queue !== 'urm-controls' && !(hosting === 'cloud-run' && ['urm-search', 'urm-email', 'urm-images'].includes(queue))
  );
}
