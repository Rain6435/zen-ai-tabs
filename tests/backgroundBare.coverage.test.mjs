import test from 'node:test';

// Separate file so the module is evaluated in its own process, without a `browser` global.
test('background.js can be imported without browser APIs', async () => {
  await import('../src/background.js');
});
