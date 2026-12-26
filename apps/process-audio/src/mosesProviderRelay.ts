import express from 'express';
import { createProviderRelayRouter } from './providerRelay';

// Independent of the single-slot YouTube worker. Only the allowlisted provider
// routes are published by the tunnel. No Firebase or Google credentials here.
const project = process.env.FIREBASE_PROJECT_ID;
const token = process.env.PROVIDER_EGRESS_RELAY_TOKEN?.trim();
if (!token || (project !== 'urm-app' && project !== 'urm-app-staging')) throw new Error('Missing relay configuration');
const bucket = project === 'urm-app' ? 'urm-app.appspot.com' : 'urm-app-staging.firebasestorage.app';
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
app.get('/healthz', (_req, res) => res.json({ service: 'moses-provider-relay', project }));
app.use('/internal/provider-relay', createProviderRelayRouter(token, fetch, bucket));
const server = app.listen(8080);
server.requestTimeout = 8 * 60 * 1000;
process.on('SIGTERM', () => server.close());
