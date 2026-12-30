// Run after build:prod. All requests are intercepted locally, including SDK registration.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const pw = require('@playwright/test');
(async () => {
  for (const engine of process.env.ENGINE ? [process.env.ENGINE] : ['chromium', 'webkit']) {
    const b = await pw[engine].launch({ headless: true });
    try {
      const page = await b.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
      const root = path.resolve(__dirname, '../dist'),
        external = new Set(),
        errors = [],
        logs = [];
      let loaded = false;
      page.on('pageerror', (e) => errors.push(e.name));
      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        if (u.origin !== 'https://uploader.upperroommedia.org') {
          external.add(u.host);
          const reply = (json) => route.fulfill({ json, headers: { 'access-control-allow-origin': '*' } });
          if (u.host === 'firebaseinstallations.googleapis.com')
            return reply({
              fid: 'cABCDEFGHIJKLMNOPQRSTU',
              refreshToken: 'test',
              authToken: { token: 'local-test', expiresIn: '604800s' },
            });
          // Navigate while Firebase is resolving its initial sampling configuration.
          if (u.host === 'firebaseremoteconfig.googleapis.com') {
            await page.evaluate(() => history.replaceState({}, '', '/admin/sermons/private-test'));
            return reply({ state: 'UPDATE', entries: { fpr_enabled: 'true', fpr_vc_trace_sampling_rate: '1' } });
          }
          if (u.host.includes('logging') || u.host.includes('firebaselog')) {
            const events = JSON.parse(route.request().postData()).log_event;
            for (const event of events) logs.push(JSON.parse(event.source_extension_json_proto3));
            return reply({ nextRequestWaitMillis: 10000 });
          }
          return route.abort();
        }
        const rel = u.pathname === '/login' ? '/index.html' : u.pathname;
        const f = path.resolve(root, '.' + rel);
        if (!f.startsWith(root + '/') || !fs.existsSync(f) || !fs.statSync(f).isFile()) return route.abort();
        if (rel.includes('reportPageTiming-')) loaded = true;
        return route.fulfill({ path: f });
      });
      await page.goto('https://uploader.upperroommedia.org/login?callbackurl=%2Fadmin%2Fsermons%2Fprivate-test', {
        waitUntil: 'domcontentloaded',
      });
      for (let i = 0; i < 40 && !logs.length; i++) await page.waitForTimeout(500);
      console.log(
        engine,
        'events',
        logs.map((l) => l.trace_metric?.name),
        'errors',
        errors,
        'hosts',
        [...external].filter((h) => h.includes('googleapis'))
      );
      assert.equal(new URL(page.url()).pathname, '/admin/sermons/private-test');
      assert(loaded && !errors.length && logs.length === 1 && logs[0].trace_metric.name === 'urm_login_ready');
      assert(!JSON.stringify(logs).includes('private-test') && !JSON.stringify(logs).includes('callbackurl'));
      assert.equal(logs[0].application_info.web_app_info.page_url, 'https://uploader.upperroommedia.org/');
    } finally {
      await b.close();
    }
  }
})().catch((e) => {
  console.log(e.message.slice(0, 670));
  process.exitCode = 1;
});
