import test from 'node:test';
import assert from 'node:assert/strict';
import { setupSine } from './helpers/sineHarness.mjs';

test('command elements drive tidy and undo', async () => {
  const env = setupSine();
  await env.boot();
  await env.$('cmd-tidy').emit('command');
  await env.$('cmd-undo').emit('command');
  assert.equal(env.$('status').textContent, 'no snapshots');
});
