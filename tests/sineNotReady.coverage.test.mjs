import test from 'node:test';
import assert from 'node:assert/strict';
import { setupSine, settle } from './helpers/sineHarness.mjs';

test('gives up quietly when Zen never becomes ready', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const warn = ctx.mock.method(console, 'warn', () => {});
  const env = setupSine({ ids: [] });
  // Wait for the import to finish: only then is the startup timer scheduled.
  await env.boot();
  ctx.mock.timers.tick(15000);
  await settle();
  assert.match(warn.mock.calls[0].arguments[1], /did not become ready/);
  assert.equal(env.$('panel'), null);
});
