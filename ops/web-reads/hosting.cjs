const config = require('../../firebase.web.json');
config.hosting.rewrites.unshift({
  source: '/api/reads/**',
  run: { serviceId: 'web-reads', region: 'us-central1' },
});
process.stdout.write(JSON.stringify(config));
