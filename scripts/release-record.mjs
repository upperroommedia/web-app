#!/usr/bin/env node
// Runs one deployment command and records which commit it left live. For parts whose
// running state does not name a commit. Call it inside scripts/temporal-deploy-guard.mjs,
// whose lock keeps two deployments from recording over each other.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RECORDS, google, possible } from './release-live.mjs';
import { COMMIT, releaseEnvironment } from './release-parts.mjs';

export async function record({ id, commit, api, run, now = () => new Date().toISOString() }) {
  // Written first: if the command stops halfway, the next release deploys this part again. It also
  // needs every version that can still be live, to see which other parts they depend on.
  const previous = possible((await api.document(RECORDS))?.[id]).join(',');
  await api.setField(RECORDS, id, { pending: commit, ...(previous ? { previous } : {}), at: now() });
  const status = run();
  if (status !== 0) return status || 1;
  await api.setField(RECORDS, id, { commit, at: now() });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [name, id, commit, separator, command, ...args] = process.argv.slice(2);
  if (!['firestore', 'database', 'storage'].includes(id) || !COMMIT.test(commit ?? '') || separator !== '--' || !command)
    throw new Error('Usage: release-record.mjs staging|production firestore|database|storage COMMIT -- COMMAND ARGS...');
  const run = () => spawnSync(command, args, { stdio: 'inherit' }).status;
  process.exitCode = await record({ id, commit, run, api: google({ project: releaseEnvironment(name).project }) });
}
