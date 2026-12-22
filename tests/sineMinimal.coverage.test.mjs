import test from 'node:test';
import assert from 'node:assert/strict';
import { setupSine } from './helpers/sineHarness.mjs';

// No popupset, keyset or unload hook, and a previous instance that tears down cleanly.
test('startup works in a minimal window', async () => {
  const env = setupSine({ ids: ['nav-bar-customization-target'] });
  delete env.win.addUnloadListener;
  let tornDown = false;
  window.__zenAiTabsTeardown = () => (tornDown = true);
  await env.boot();
  assert.equal(tornDown, true);
  assert.equal(env.$('key-tidy'), null);
  assert.ok(env.$('panel'));
  window.__zenAiTabsTeardown();
});
