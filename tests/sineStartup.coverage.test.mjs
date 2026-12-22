import test from 'node:test';
import assert from 'node:assert/strict';
import { setupSine, settle } from './helpers/sineHarness.mjs';

// Groups mode, a late toolbar, leftovers from a previous load, and no <commandset>.
test('startup waits for the UI and replaces a previous instance', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const env = setupSine({ prefs: { mode: 'groups' }, ids: ['mainKeyset', 'zen-ai-tabs-button'] });
  window.__zenAiTabsTeardown = () => { throw new Error('stale'); };
  // Wait for the import to finish: only then is the startup timer scheduled.
  await env.boot();
  assert.equal(env.doc.getElementById('nav-bar'), null);
  const bar = env.doc.createElement('toolbar');
  bar.id = 'nav-bar';
  const createNew = env.doc.createElement('toolbarbutton');
  createNew.id = 'zen-create-new-button';
  bar.appendChild(createNew);
  env.doc.documentElement.appendChild(bar);
  ctx.mock.timers.tick(100);
  await settle();

  assert.deepEqual(bar.children.map((c) => c.id), ['zen-ai-tabs-button', 'zen-create-new-button']);
  assert.equal(env.win.gZenWindowSync.__zenAiTabsPatched, true);
  await env.$('key-tidy').emit('command');
  await env.$('key-undo').emit('command');
  assert.equal(env.$('cmd-tidy'), null);
  window.__zenAiTabsTeardown();
  assert.equal(env.win.gZenWindowSync.__zenAiTabsPatched, undefined);
});
