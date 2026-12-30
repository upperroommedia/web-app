import { createRequire } from 'node:module';
const load = createRequire(__filename);

// Identity Platform's deadline includes module loading. Discovery and the
// emulator need the whole registry, but a deployed blocking hook never does.
const target = process.env.FUNCTION_TARGET;
if (target === 'setuserroleonsignin' || target === 'setuserroleoncreate') {
  const { setGlobalOptions } = load('firebase-functions/v2/options') as typeof import('firebase-functions/v2/options');
  setGlobalOptions({ secrets: ['RUNTIME_ALERT_RECIPIENTS', 'FUNCTIONS_SENTRY_DSN', 'PROVIDER_EGRESS_RELAY_TOKEN'] });
  const identity = load(
    '../../functions/src/setUserRoleOnCreate'
  ) as typeof import('../../functions/src/setUserRoleOnCreate');
  exports[target] = target === 'setuserroleonsignin' ? identity.setUserRoleOnSignIn : identity.default;
} else {
  module.exports = load('./handlers') as typeof import('./handlers');
}
