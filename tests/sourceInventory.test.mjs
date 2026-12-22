import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const scripts = (dir) =>
  readdirSync(new URL(dir, root), { recursive: true })
    .map((f) => `${dir}${f}`)
    .filter((f) => /\.m?js$/.test(f));

// Node's coverage report silently omits files that no test loads, so a new source file
// could slip past the 100% gate. Every one must be imported by some test.
test('every source file is loaded by the test suite', () => {
  const sources = [...scripts('src/'), ...scripts('zen/'), ...scripts('bench/'), 'zen-ai-tabs.uc.mjs'];
  const tests = scripts('tests/').map(read).join('\n');
  for (const file of sources) assert.ok(tests.includes(`../${file}`), `${file} is not loaded by any test`);
});
