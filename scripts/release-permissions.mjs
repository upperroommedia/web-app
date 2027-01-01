// Asks Google, before the deployment lock is taken, whether this account may do everything that
// the planned parts need. A command that is refused halfway leaves the lock behind and can leave
// a part half deployed. The lists follow firebase-tools 15.33.0, which finds most of these out
// only while it deploys.
import { part } from './release-parts.mjs';

const firebase = ['firebase.projects.get', 'serviceusage.services.get'];
const rules = [
  'firebaserules.releases.create', 'firebaserules.releases.get', 'firebaserules.releases.list', 'firebaserules.releases.update',
  'firebaserules.rulesets.create', 'firebaserules.rulesets.get', 'firebaserules.rulesets.test',
];
/** What each part needs on the project. */
export const projectPermissions = {
  // The lock, and the record of the deployed rules.
  lock: ['datastore.databases.get', 'datastore.entities.create', 'datastore.entities.delete', 'datastore.entities.get', 'datastore.entities.update'],
  firestore: [...firebase, ...rules, 'datastore.indexes.create', 'datastore.indexes.list', 'datastore.indexes.update'],
  database: [...firebase, 'firebasedatabase.instances.get', 'firebasedatabase.instances.update'],
  storage: [...firebase, ...rules],
  functions: [
    ...firebase,
    'cloudfunctions.functions.create', 'cloudfunctions.functions.delete', 'cloudfunctions.functions.generateUploadUrl',
    'cloudfunctions.functions.get', 'cloudfunctions.functions.list', 'cloudfunctions.functions.setIamPolicy',
    'cloudfunctions.functions.sourceCodeSet', 'cloudfunctions.functions.update', 'cloudfunctions.operations.get',
    'run.services.get', 'run.services.getIamPolicy', 'run.services.setIamPolicy',
    'secretmanager.secrets.get', 'secretmanager.versions.get',
  ],
  queues: ['cloudtasks.queues.create', 'cloudtasks.queues.get', 'cloudtasks.queues.update'],
  schedules: ['cloudscheduler.jobs.create', 'cloudscheduler.jobs.get', 'cloudscheduler.jobs.update'],
  web: [...firebase, 'firebasehosting.sites.get', 'firebasehosting.sites.update'],
};
/** Secrets that scripts/deploy-static-web.sh reads for the build. */
export const webSecrets = ['ALGOLIA_APP_ID', 'WEB_APP_SENTRY_AUTH_TOKEN', 'WEB_APP_SENTRY_DSN'];
/** The Firebase CLI turns on any of these that is off. A release does not. */
const functionsApis = ['artifactregistry', 'cloudbuild', 'cloudfunctions', 'eventarc', 'pubsub', 'run', 'runtimeconfig', 'secretmanager', 'storage'].map((name) => name + '.googleapis.com');

const unique = (list) => [...new Set(list)].sort();
const isStorage = (type) => type?.startsWith('google.cloud.storage.');

/** What the planned parts need. `found` gives what discoverFunctions read from the source of a
 * part, `functions` are the live ones. */
export function requirements({ environment, ids, found, functions }) {
  const project = [...projectPermissions.lock], accounts = [], buckets = [], secrets = new Map(), apis = [], grants = [], refusals = [];
  for (const id of ids) {
    const { codebases } = part(id);
    if (!codebases) {
      project.push(...projectPermissions[id]);
      if (id === 'storage') buckets.push(environment.bucket);
      if (id === 'web') for (const secret of webSecrets) secrets.set(secret, ['secretmanager.versions.access']);
      continue;
    }
    project.push(...projectPermissions.functions);
    // The CLI insists on this account for every functions deployment, whatever the functions use.
    accounts.push(`${environment.project}@appspot.gserviceaccount.com`);
    const { want, parameter = () => undefined } = found(id);
    for (const [codebase, build] of Object.entries(want)) {
      const live = functions.filter((f) => f.labels?.['firebase-functions-codebase'] === codebase);
      const runAs = unique(live.map((f) => f.serviceConfig?.serviceAccountEmail).filter(Boolean));
      accounts.push(...runAs);
      apis.push(...functionsApis, ...(build.requiredAPIs ?? []).map((a) => a.api));
      const endpoints = Object.entries(build.endpoints ?? {});
      if (endpoints.some(([, e]) => e.taskQueueTrigger)) project.push(...projectPermissions.queues), apis.push('cloudtasks.googleapis.com');
      if (endpoints.some(([, e]) => e.scheduleTrigger)) project.push(...projectPermissions.schedules), apis.push('cloudscheduler.googleapis.com');
      // For its first event, and its first Storage event, the CLI changes the project's permissions.
      const events = endpoints.map(([, e]) => e.eventTrigger?.eventType).filter(Boolean);
      const known = live.map((f) => f.eventTrigger?.eventType).filter(Boolean);
      if ((events.length && !known.length) || (events.some(isStorage) && !known.some(isStorage)))
        refusals.push(`${codebase} gets its first event of a kind, which changes the project's permissions. An administrator has to deploy it once`);
      const bound = new Set(live.flatMap((f) => (f.serviceConfig?.secretEnvironmentVariables ?? []).map((s) => s.secret)));
      for (const { key, secret = key } of endpoints.flatMap(([, e]) => e.secretEnvironmentVariables ?? [])) {
        // A kit's settings can name another secret, as NAME, NAME:VERSION or projects/PROJECT/secrets/NAME.
        const name = parameter(codebase, 'FIREBASE_SECRET_REF_' + key)?.replace(/^projects\/[^/]+\/secrets\//, '').split(/[:#@/]/)[0] ?? secret;
        if (!bound.has(name) && !grants.some((g) => g.codebase === codebase && g.secret === name)) grants.push({ codebase, secret: name, accounts: runAs });
      }
    }
  }
  return { project: unique(project), accounts: unique(accounts), buckets, secrets, apis: unique(apis), grants, refusals };
}

/** Everything that would stop the deployment, in words. Empty when it can start. Changes nothing. */
export async function missingAccess({ api, ...options }) {
  const needed = requirements(options);
  const answers = await Promise.all([
    api.missingPermissions('project', options.environment.project, needed.project),
    ...needed.accounts.map((account) => api.missingPermissions('account', account, ['iam.serviceAccounts.actAs'])),
    ...needed.buckets.map((bucket) => api.missingPermissions('bucket', bucket, ['storage.buckets.get', 'storage.buckets.update'])),
    ...[...needed.secrets].map(([secret, permissions]) => api.missingPermissions('secret', secret, permissions)),
  ]);
  const names = ['the project', ...needed.accounts, ...needed.buckets, ...needed.secrets.keys()];
  const problems = answers.flatMap((missing, i) => (missing.length ? [`This account may not use ${missing.join(', ')} on ${names[i]}.`] : []));
  for (const name of needed.apis) if (!(await api.apiEnabled(name))) problems.push(`${name} is not enabled in this project. An administrator has to enable it.`);
  for (const { secret, accounts } of needed.grants) {
    const readers = await api.secretReaders(secret);
    if (!readers) {
      problems.push(`The functions now use the secret ${secret}, which does not exist in this project. An administrator has to add it.`);
      continue;
    }
    const without = accounts.filter((account) => !readers.includes('serviceAccount:' + account));
    // A new codebase has no account yet. Its first deployment is refused elsewhere.
    if (without.length) problems.push(`${without.join(', ')} may not read the secret ${secret}, which the functions now use. An administrator has to grant Secret Manager Secret Accessor on that secret.`);
  }
  return [...problems, ...needed.refusals.map((text) => text + '.')];
}
