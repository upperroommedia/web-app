'use strict';

// Firebase Functions captures console.debug on import. Never log directory records or request bodies.
console.debug = () => {};
const project = process.env.FIREBASE_PROJECT_ID;
const test =
  project === 'demo-temporal-ci' &&
  !process.env.K_SERVICE &&
  ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST'].every((key) =>
    /^127\.0\.0\.1:\d+$/.test(process.env[key] || '')
  );
if (
  !test &&
  (project !== 'urm-app-staging' ||
    process.env.STAGING_PROVIDER_MODE !== 'sandbox' ||
    process.env.NODE_ENV !== 'production' ||
    process.env.FIREBASE_CONFIG ||
    Object.keys(process.env).some((key) => key.includes('EMULATOR') && process.env[key]) ||
    ['GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID'].some(
      (key) => process.env[key] && process.env[key] !== project
    ))
)
  throw new Error('Expected the staging sandbox or isolated test emulators');

const express = require('express');
const { getApp } = require('firebase-admin/app');

// Mount the SDK's HTTP handlers. Calling .run would bypass Firebase token validation.
const routes = new Map([
  ['listusers', require('../../functions/src/listUsers').default],
  ['getusersbyids', require('../../functions/src/getUsersByIds').default],
  ['listrolerequests', require('../../functions/src/roleRequests/listRoleRequests').default],
  ['listspeakerrequests', require('../../functions/src/speakerRequests/listSpeakerRequests').default],
  ['listinvites', require('../../functions/src/invites/listInvites').default],
  ['getProviderSandboxStatus', require('../../functions/src/providerSandbox/admin').getProviderSandboxStatus],
]);
if (getApp().options.projectId !== project) throw new Error('Firebase project mismatch');

const app = express();
app.disable('x-powered-by');
app.disable('etag');
app.enable('case sensitive routing');
app.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
// Bind each trusted SDK handler at startup. Request data never selects a method.
for (const [name, handler] of routes) {
  app.post('/api/reads/' + name, express.json({ limit: '128kb', inflate: false }), (req, res, next) => {
    const start = performance.now();
    res.on('finish', () =>
      console.info(
        JSON.stringify({
          event: 'read_finished',
          name,
          status: res.statusCode,
          ms: Math.round(performance.now() - start),
        })
      )
    );
    if (!req.header('Authorization')) {
      return res.status(401).json({ error: { status: 'UNAUTHENTICATED', message: 'Sign in first.' } });
    }
    return Promise.resolve(handler(req, res)).catch(next);
  });
}
app.use((_req, res) => res.sendStatus(404));
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: { status: 'INVALID_ARGUMENT', message: 'Invalid request.' } });
  }
  console.error('Unhandled web read failure');
  return res.status(500).json({ error: { status: 'INTERNAL', message: 'Read failed.' } });
});

module.exports = app;
if (require.main === module) {
  app.listen(Number(process.env.PORT || 8080), () =>
    console.info(
      JSON.stringify({
        event: 'web_reads_ready',
        ms: Math.round(process.uptime() * 1000),
      })
    )
  );
}
