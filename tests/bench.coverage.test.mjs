import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bench = new URL('../bench/bench.mjs', import.meta.url);

test('bench refuses to run without an API key', () => {
  const res = spawnSync(process.execPath, [fileURLToPath(bench)], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /apiKey required/);
});

test('bench prints one row per run, without any network access', async (ctx) => {
  const rows = [];
  ctx.mock.method(console, 'log', () => {});
  ctx.mock.method(console, 'table', (r) => rows.push(...r));
  ctx.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"groups":[]}' }] } }] }),
  }));
  const argv = process.argv;
  process.argv = [argv[0], 'bench', 'gemini', 'test-key'];
  try {
    await import(bench.href);
  } finally {
    process.argv = argv;
  }
  assert.equal(rows.length, 3);
  assert.equal(rows[0].run, 1);
});
