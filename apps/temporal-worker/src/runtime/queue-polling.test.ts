import { queuePollsWorkflows } from './queue-polling';

test('only normal managed Cloud Run media workers can poll audio workflows', () => {
  for (const project of ['urm-app-staging', 'urm-app', 'demo-other']) {
    for (const hosting of ['cloud-run', 'traditional']) {
      expect(queuePollsWorkflows(hosting, 'urm-media', project)).toBe(
        ['urm-app-staging', 'urm-app'].includes(project) && hosting === 'cloud-run'
      );
      expect(queuePollsWorkflows(hosting, 'urm-media', project, true)).toBe(false);
      expect(queuePollsWorkflows(hosting, 'urm-orchestration', project)).toBe(true);
      expect(queuePollsWorkflows(hosting, 'urm-controls', project)).toBe(false);
      for (const queue of ['urm-email', 'urm-search', 'urm-images']) {
        expect(queuePollsWorkflows(hosting, queue, project)).toBe(hosting === 'traditional');
      }
    }
  }
});
