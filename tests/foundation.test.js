import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const readProjectFile = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('project metadata declares the supported runtime and check scripts', async () => {
  const packageJson = JSON.parse(await readProjectFile('../package.json'));

  assert.equal(packageJson.engines.node, '^22.13.0 || >=24');
  assert.equal(packageJson.scripts.test, 'node --test tests/*.test.js');
  assert.equal(packageJson.scripts['test:integration'], 'node --test tests/integration/*.test.js');
  assert.equal(packageJson.scripts['test:e2e'], 'node --test tests/e2e/*.test.js');
  assert.equal(packageJson.scripts.lint, 'eslint . --max-warnings=0');
});

test('project documentation records the phase boundary and safety constraints', async () => {
  const [readme, architecture, safety] = await Promise.all([
    readProjectFile('../README.md'),
    readProjectFile('../docs/architecture.md'),
    readProjectFile('../docs/safety.md'),
  ]);

  assert.match(readme, /Phase 0/);
  assert.match(architecture, /No later phase is started without explicit authorization/);
  assert.match(safety, /arbitrary external URLs/);
  assert.match(safety, /No deployment-level outbound firewall is configured/);
});

test('the frontend entry has no hosted-visible localhost instructions', async () => {
  const [html, readme] = await Promise.all([
    readProjectFile('../src/client/index.html'),
    readProjectFile('../README.md'),
  ]);

  assert.match(html, /LimitScope requires JavaScript/);
  assert.doesNotMatch(html, /127\.0\.0\.1|npm run dev|local web server/i);
  assert.match(readme, /Do not open `src\/client\/index\.html` as a file/);
});
