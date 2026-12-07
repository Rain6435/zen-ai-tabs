import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCandidateLabels,
  assembleLocalGroups,
  classifyLocal,
} from '../src/adapters/localFirefox.js';
import { classifyChromeLocal, resetChromeLocalEngine } from '../zen/localChrome.mjs';

test('buildCandidateLabels deduplicates existing topic labels and display names', () => {
  const labels = buildCandidateLabels(['💻 Dev', 'Software Development', 'My Project', 'My Project']);
  assert.ok(labels.includes('software development'));
  assert.ok(labels.includes('My Project'));
  assert.equal(labels.includes('💻 Dev'), false);
  assert.equal(labels.filter((l) => l === 'My Project').length, 1);
  assert.ok(labels.length <= 20);
});

test('assembleLocalGroups preserves existing casing and allows 1-tab existing-group merge', () => {
  const entries = [
    { tabId: 10, label: 'software development', score: 0.8 },
    { tabId: 11, label: 'news', score: 0.7 },
    { tabId: 12, label: 'news', score: 0.65 },
    { tabId: 13, label: 'travel', score: 0.9 }, // only 1 tab for non-existing group -> skipped
    { tabId: 14, label: 'finance', score: 0.2 }, // below MIN_SCORE -> skipped
  ];
  const { groups } = assembleLocalGroups(entries, ['💻 dev']);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, '💻 dev');
  assert.deepEqual(groups[0].tabIds, [10]);
  assert.equal(groups[1].name, '📰 News');
  assert.deepEqual(groups[1].tabIds, [11, 12]);
});

test('classifyLocal caches createEngine across runs and recovers on dead port', async () => {
  const prevBrowser = globalThis.browser;
  let createCount = 0;
  let runCount = 0;
  let failNextRun = false;

  globalThis.browser = {
    trial: {
      ml: {
        async createEngine(opts) {
          createCount++;
          assert.equal(opts.taskName, 'zero-shot-classification');
        },
        async runEngine(req) {
          runCount++;
          assert.equal(req.options.multi_label, true);
          if (failNextRun) {
            failNextRun = false;
            throw new Error('Port does not exist');
          }
          return { labels: ['software development', 'work'], scores: [0.85, 0.2] };
        },
      },
    },
  };

  try {
    const tabs = [
      { id: 1, domain: 'github.com', title: 'PR #1' },
      { id: 2, domain: 'github.com', title: 'PR #2' },
    ];
    const r1 = await classifyLocal(tabs, []);
    assert.equal(createCount, 1);
    assert.equal(r1.groups.length, 1);

    const r2 = await classifyLocal(tabs, []);
    assert.equal(createCount, 1);
    assert.equal(r2.groups.length, 1);

    failNextRun = true;
    const r3 = await classifyLocal(tabs, []);
    assert.equal(createCount, 2);
    assert.equal(runCount, 7);
    assert.equal(r3.groups.length, 1);
  } finally {
    globalThis.browser = prevBrowser;
  }
});

test('classifyChromeLocal enables browser.ml.enable, reuses EngineProcess engine, and recovers on dead port', async () => {
  resetChromeLocalEngine();
  const prefs = new Map([['browser.ml.enable', false]]);
  let createCalls = 0;
  let failOnce = false;

  const mockWin = {
    Services: {
      prefs: {
        getBoolPref: (k, d) => (prefs.has(k) ? prefs.get(k) : d),
        setBoolPref: (k, v) => prefs.set(k, v),
      },
    },
    ChromeUtils: {
      importESModule(uri) {
        assert.equal(uri, 'chrome://global/content/ml/EngineProcess.sys.mjs');
        return {
          async createEngine(opts) {
            createCalls++;
            assert.equal(opts.taskName, 'zero-shot-classification');
            return {
              async run(req) {
                assert.equal(req.options.multi_label, true);
                if (failOnce) {
                  failOnce = false;
                  throw new Error('Port does not exist');
                }
                return { labels: ['documentation', 'work'], scores: [0.9, 0.1] };
              },
            };
          },
        };
      },
    },
  };

  try {
    const tabs = [
      { id: 1, domain: 'developer.mozilla.org', title: 'Array' },
      { id: 2, domain: 'docs.python.org', title: 'asyncio' },
    ];
    const r1 = await classifyChromeLocal(tabs, [], { win: mockWin });
    assert.equal(prefs.get('browser.ml.enable'), true);
    assert.equal(createCalls, 1);
    assert.equal(r1.groups[0].name, '📚 Docs');

    failOnce = true;
    const r2 = await classifyChromeLocal(tabs, [], { win: mockWin });
    assert.equal(createCalls, 2);
    assert.equal(r2.groups[0].name, '📚 Docs');
  } finally {
    resetChromeLocalEngine();
  }
});
