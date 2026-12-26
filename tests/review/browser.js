// PW_ENTRY must point to an existing Playwright index.mjs. Uses the in-memory repository.
import { createServer } from 'node:http';
import { createApp } from '../../src/server/app.js';
import { createTestHarness } from '../e2e/support/test-harness.js';
import { VALID_USERS } from '../e2e/support/fixtures.js';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PW_ENTRY);
const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const app = await createTestHarness();
const server = createServer();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
server.on('request', createApp({ repository: app.repository, allowedOrigins: [origin],
  serveClient: true, emailService: {}, logEvent: () => {} }));
try {
  console.log(browser.version());
  const user = await app.createAuthenticatedUser(VALID_USERS.alice);
  const post = (path, body) => app.request(path, { method: 'POST', cookie: user.cookie, csrf: user.csrfToken, body });
  const name = '<b>Synthetic</b>';
  const profile = await post('/api-profiles', { name });
  const policy = await post('/api-profiles/' + profile.data.id + '/policy', {});
  assert.equal(policy.status, 201);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.context().addCookies(user.cookie.split('; ').map(pair => {
    const [name, value] = pair.split('=');
    return { name, value, url: origin, httpOnly: name.endsWith('session') };
  }));
  let errors = 0;
  page.on('pageerror', () => errors++);
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const key of ['overview', 'observations', 'simulation', 'inference', 'inspect', 'history', 'compare', 'experiments', 'benchmarks', 'account', 'policy']) {
      await page.goto(origin + '/?page=' + key, { waitUntil: 'networkidle' });
      await page.keyboard.press('Tab');
      const stats = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - innerWidth,
        noTab: document.activeElement === document.body,
        main: document.querySelectorAll('main').length,
        unlabelled: [...document.querySelectorAll('input,select,textarea,button')].filter(e =>
          e.offsetWidth && !e.labels?.length && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby')
          && !e.textContent.trim() && !e.title).map(e => e.id || e.outerHTML.slice(0, 55)),
      }));
      if (stats.overflow || stats.noTab || stats.main !== 1 || stats.unlabelled.length) console.log(width, key, stats);
    }
    assert.equal(await page.locator('#policy-profile-select option').first().textContent(), name);
    assert.match(await page.getByRole('note').filter({ hasText: 'Illustrative example' }).textContent(), /10 requests per 1000 ms, 30 requests total/);
    for (const type of ['JSON', 'Markdown']) {
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download ' + type }).click();
      const data = await readFile(await (await download).path(), 'utf8');
      if (type === 'JSON') assert.deepEqual(JSON.parse(data), policy.data.exportJson);
      else assert.equal(data, policy.data.markdownReport);
    }
    await page.getByRole('button', { name: /Simulate Policy vs/ }).click();
    assert.equal(await page.locator('.naive-col .text-danger').textContent(), '20');
    assert.equal(await page.locator('.paced-col .text-success').textContent(), '0');
    console.log(width, 'downloads and fallback simulation OK');
  }
  assert.equal(errors, 0);
} finally {
  await browser.close();
  server.close();
  await app.close();
}
