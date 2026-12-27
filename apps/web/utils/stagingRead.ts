// Only these side-effect-free reads share a staging instance. Keep every write on its original boundary.
const reads = new Set([
  'listusers',
  'getusersbyids',
  'listrolerequests',
  'listspeakerrequests',
  'listinvites',
  'getProviderSandboxStatus',
]);
const origins = new Set([
  'https://staging.uploader.upperroommedia.org',
  'https://urm-app-staging.web.app',
  'https://urm-app-staging.firebaseapp.com',
]);
export function stagingReadUrl(name: string, projectId: string | undefined, origin: string, emulator: boolean) {
  if (emulator || projectId !== 'urm-app-staging' || !origins.has(origin) || !reads.has(name)) return undefined;
  return origin + '/api/reads/' + name;
}
