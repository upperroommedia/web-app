'use strict';
// systemd passes a loopback socket. Cloud Tasks authenticates the wake,
// and the release-bound worker reads work exclusively from Temporal.
const { createServer } = require('node:http');
const { execFile } = require('node:child_process');
const production = process.env.REQUEST_PROJECT === 'urm-app';
if (process.env.REQUEST_PROJECT && !production && process.env.REQUEST_PROJECT !== 'urm-app-staging')
  throw Error('Unknown wake project');
const audience = production
  ? 'https://moses-guest.upperroommedia.org/internal/production-youtube'
  : 'https://yt-moses-staging.upperroommedia.org/internal/staging-youtube';
const account = process.env.WAKE_ACCOUNT;
function permitted(p, expected) {
  return (
    (production
      ? expected === 'td-r-ed7bb1ad1f94e673533c@urm-app.iam.gserviceaccount.com' && p?.sub === '112761266808149693170'
      : /^td-r-[0-9a-f]{20}@urm-app-staging[.]iam[.]gserviceaccount[.]com$/.test(expected)) &&
    p?.email === expected &&
    p.email_verified === true &&
    p.aud === audience &&
    ['https://accounts.google.com', 'accounts.google.com'].includes(p.iss)
  );
}
if (require.main === module) {
  const { OAuth2Client } = require('google-auth-library');
  const client = new OAuth2Client();
  let timer;
  const drain = () => {
    clearTimeout(timer);
    timer = setTimeout(() => server.close(), 8000);
  };
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 8000 }, async (req, res) => {
    req.resume();
    const finish = (status) => {
      res.writeHead(status, { Connection: 'close' }).end();
      drain();
    };
    if (req.method !== 'POST' || req.url !== new URL(audience).pathname + '/wake') return finish(404);
    const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token) return finish(401);
    try {
      const ticket = await client.verifyIdToken({ idToken: token, audience });
      if (!permitted(ticket.getPayload(), account)) return finish(403);
    } catch {
      return finish(401);
    }
    execFile(
      '/usr/bin/systemctl',
      ['--user', 'start', production ? 'urm-direct-production-youtube.service' : 'urm-direct-staging-youtube.service'],
      { timeout: 6000 },
      (err) => finish(err ? 503 : 204)
    );
  });
  server.listen({ fd: 3 }, drain);
}
module.exports = { permitted };
