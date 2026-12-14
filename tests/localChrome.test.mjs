import test from 'node:test';
import assert from 'node:assert/strict';
import {
  poolEmbedding,
  cosineSimilarity,
  agglomerativeClusterCosine,
  extractClusterKeywords,
  buildTopicPrompt,
  cleanTopicLabel,
  classifyChromeLocal,
  resetChromeLocalEngine,
} from '../zen/localChrome.mjs';

test('poolEmbedding handles tensors, 2D arrays, nested embedding objects, and L2 normalizes', () => {
  const fromTensor = poolEmbedding({ data: new Float32Array([3, 4]), dims: [1, 2] });
  assert.ok(Math.abs(fromTensor[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(fromTensor[1] - 0.8) < 1e-6);

  const from3DTensor = poolEmbedding({ data: new Float32Array([1, 0, 1, 2]), dims: [1, 2, 2] });
  assert.ok(Math.abs(cosineSimilarity(from3DTensor, [1, 1]) - 1) < 1e-6);

  const fromNested = poolEmbedding([[ [2, 0], [0, 2] ]]);
  assert.ok(Math.abs(cosineSimilarity(fromNested, [1, 1]) - 1) < 1e-6);

  const fromObj = poolEmbedding([{ embedding: [0, 5] }]);
  assert.deepEqual(fromObj, [0, 1]);
});

test('agglomerativeClusterCosine separates distinct clusters and keeps outliers separate', () => {
  const vectors = [
    [1, 0, 0],
    [0.95, 0.31, 0],
    [0, 1, 0],
    [0.2, 0.98, 0],
    [0, 0, 1],
  ];
  const clusters = agglomerativeClusterCosine(vectors, 0.3);
  const sorted = clusters.map((c) => [...c].sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(sorted, [[0, 1], [2, 3], [4]]);
});

test('extractClusterKeywords, buildTopicPrompt, and cleanTopicLabel sanitize smart-tab-topic output', () => {
  const tabs = [
    { id: 1, domain: 'amazon.com', title: 'USB-C Hub 7-in-1 Adapter' },
    { id: 2, domain: 'bestbuy.com', title: 'Wireless Keyboard Adapter Deals' },
  ];
  const kws = extractClusterKeywords(tabs);
  assert.ok(kws.includes('adapter'));

  const prompt = buildTopicPrompt(tabs);
  assert.match(prompt, /^Topic from keywords: .*titles: \nUSB-C Hub/);

  assert.equal(cleanTopicLabel('shopping deals deals', tabs), 'Shopping Deals');
  assert.equal(cleanTopicLabel('"none"', tabs), 'Adapter Usb');
  assert.equal(cleanTopicLabel('adult content', tabs), 'Adapter Usb');
  assert.equal(cleanTopicLabel('Very Long Topic Name Exceeding Eighteen Chars', tabs), 'Very Long Topic');
});

test('classifyChromeLocal runs smart-tab-embedding + smart-tab-topic, merges existing groups, and recovers dead ports', async () => {
  resetChromeLocalEngine();
  const prefs = new Map([['browser.ml.enable', false]]);
  let embedCreates = 0;
  let topicCreates = 0;
  let failEmbedOnce = false;
  let failTopicOnce = false;

  const vecForText = (text) => {
    const t = text.toLowerCase();
    if (/(dev|github|rust|borrow|tokio|parser)/.test(t)) return [1, 0, 0];
    if (/(amazon|bestbuy|hub|keyboard|shopping)/.test(t)) return [0, 1, 0];
    return [0, 0, 1];
  };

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
            if (opts.taskName === 'feature-extraction') {
              embedCreates++;
              assert.equal(opts.modelId, 'Mozilla/smart-tab-embedding');
              return {
                async run(req) {
                  if (failEmbedOnce) {
                    failEmbedOnce = false;
                    throw new Error('Port does not exist');
                  }
                  const input = req.args[0][0];
                  return { data: new Float32Array(vecForText(input)), dims: [1, 3] };
                },
              };
            }
            if (opts.taskName === 'text2text-generation') {
              topicCreates++;
              assert.equal(opts.modelId, 'Mozilla/smart-tab-topic');
              return {
                async run(req) {
                  if (failTopicOnce) {
                    failTopicOnce = false;
                    throw new Error('Port does not exist');
                  }
                  const prompt = req.args[0];
                  if (prompt.includes('Keyboard')) return [{ generated_text: 'tech shopping shopping' }];
                  return [{ generated_text: 'general tabs' }];
                },
              };
            }
            throw new Error(`Unexpected task: ${opts.taskName}`);
          },
        };
      },
    },
  };

  try {
    const tabs = [
      { id: 1, domain: 'docs.rs', title: 'Tokio async runtime' },
      { id: 2, domain: 'amazon.com', title: 'USB-C Hub Adapter' },
      { id: 3, domain: 'bestbuy.com', title: 'Mechanical Keyboard' },
      { id: 4, domain: 'nytimes.com', title: 'Morning Briefing' },
    ];
    const existing = [
      { name: '💻 Dev', sampleTitles: ['Fix parser (github.com)', 'Rust borrow checker (stackoverflow.com)'] },
    ];

    const r1 = await classifyChromeLocal(tabs, existing, { win: mockWin, extraModels: [] });
    assert.equal(prefs.get('browser.ml.enable'), true);
    assert.equal(embedCreates, 1);
    assert.equal(topicCreates, 1);
    assert.equal(r1.groups.length, 2);
    assert.deepEqual(r1.groups[0].name, '💻 Dev');
    assert.deepEqual(r1.groups[0].tabIds, [1]);
    assert.deepEqual(r1.groups[1].name, 'Tech Shopping');
    assert.deepEqual(r1.groups[1].tabIds.sort((a, b) => a - b), [2, 3]);

    // Dead-port recovery on both engines after cache reset of a new uncached tab
    failEmbedOnce = true;
    failTopicOnce = true;
    const r2 = await classifyChromeLocal(
      [
        { id: 10, domain: 'newegg.com', title: 'NVMe SSD shopping deal' },
        { id: 11, domain: 'ebay.com', title: 'Mechanical Keyboard auction' },
      ],
      [],
      { win: mockWin, extraModels: [] }
    );
    assert.equal(embedCreates, 2);
    assert.equal(topicCreates, 2);
    assert.equal(r2.groups.length, 1);
    assert.equal(r2.groups[0].name, 'Tech Shopping');
    assert.deepEqual(r2.groups[0].tabIds.sort((a, b) => a - b), [10, 11]);
  } finally {
    resetChromeLocalEngine();
  }
});

import { agglomerativeClusterMatrix, isGenericTab, fusedDistanceMatrix, buildEmbedInput } from '../zen/localChrome.mjs';

test('agglomerativeClusterMatrix cuts on a precomputed distance matrix', () => {
  const D = [
    [0, 0.1, 5, 5],
    [0.1, 0, 5, 5],
    [5, 5, 0, 0.2],
    [5, 5, 0.2, 0],
  ];
  const out = agglomerativeClusterMatrix(D, 1).map((c) => c.sort());
  assert.deepEqual(out.sort((a, b) => a[0] - b[0]), [[0, 1], [2, 3]]);
});

test('isGenericTab flags app pages but spares tabs with urlHint or snippet context', () => {
  assert.equal(isGenericTab({ title: 'Gmail - Inbox (12)', domain: 'mail.google.com' }), true);
  assert.equal(
    isGenericTab({ title: 'Inbox (12)', domain: '127.0.0.1', snippet: 'Compose Archive Snooze' }),
    true
  );
  assert.equal(isGenericTab({ title: 'YouTube', domain: 'youtube.com' }), true);
  assert.equal(isGenericTab({ title: 'Netflix', domain: 'netflix.com' }), true);
  assert.equal(isGenericTab({ title: 'Overview', domain: 'github.com', urlHint: 'rust lang tokio' }), false);
  assert.equal(
    isGenericTab({ title: 'Home', domain: 'example.com', snippet: 'Async runtime for systems programming in Rust' }),
    false
  );
  assert.equal(isGenericTab({ title: 'Rust ownership explained', domain: 'doc.rust-lang.org' }), false);
  assert.equal(isGenericTab({ title: 'Weather: Montreal, QC', domain: 'weather.com' }), false);
});

test('buildEmbedInput enriches title with novel urlHint tokens and snippet', () => {
  assert.equal(buildEmbedInput({ title: 'Tokio runtime', domain: 'docs.rs' }), 'Tokio runtime (docs.rs)');
  assert.equal(
    buildEmbedInput({
      title: 'Overview',
      domain: 'github.com',
      urlHint: 'github tokio async runtime',
      snippet: 'Asynchronous IO for Rust applications',
    }),
    'Overview (github.com) - tokio async runtime: Asynchronous IO for Rust applications'
  );
});

test('fusedDistanceMatrix averages z-distances and tolerates missing vectors', () => {
  const spaces = [
    { vecs: [[1, 0], [1, 0], [0, 1]], mu: 0.5, sd: 0.5 },
    { vecs: [[1, 0], null, [0, 1]], mu: 0.5, sd: 0.5 },
  ];
  const D = fusedDistanceMatrix(spaces, 3);
  assert.ok(D[0][1] < D[0][2]);
  assert.equal(D[0][1], D[1][0]);
});

test('classifyChromeLocal invokes optional Qwen critic to peel borderline outliers', async () => {
  resetChromeLocalEngine();
  let criticCalls = 0;
  const vecMap = (t) => {
    const s = t.toLowerCase();
    if (s.includes('tokio')) return [1, 0, 0];
    if (s.includes('ownership')) return [0.99, 0.05, 0];
    if (s.includes('banana')) return [0.16, 0.98, 0];
    return [0, 0, 1];
  };
  const mockWin = {
    Services: { prefs: { getBoolPref: () => true, setBoolPref: () => {} } },
    ChromeUtils: {
      importESModule: () => ({
        async createEngine(opts) {
          if (opts.taskName === 'feature-extraction') {
            return { async run(req) { return { data: new Float32Array(vecMap(req.args[0][0])), dims: [1, 3] }; } };
          }
          if (opts.taskName === 'text2text-generation') {
            return { async run() { return [{ generated_text: 'Rust' }]; } };
          }
          if (opts.taskName === 'text-generation') {
            return {
              async run(req) {
                criticCalls++;
                const u = req.args[0][1].content;
                return [{ generated_text: [{ role: 'assistant', content: u.includes('Banana') ? 'NO' : 'YES' }] }];
              },
            };
          }
          throw new Error('Unexpected task ' + opts.taskName);
        },
      }),
    },
  };
  try {
    const res = await classifyChromeLocal(
      [
        { id: 1, domain: 'tokio.rs', title: 'Tokio async tutorial' },
        { id: 2, domain: 'doc.rust-lang.org', title: 'Rust ownership guide' },
        { id: 3, domain: 'recipes.com', title: 'Banana bread recipe' },
        { id: 4, domain: 'weather.com', title: 'Local forecast' },
      ],
      [],
      { win: mockWin, profile: 'fast', clusterZ: -0.5, llmCritic: true }
    );
    assert.ok(criticCalls >= 1);
    assert.equal(res.groups.length, 1);
    assert.deepEqual(res.groups[0].tabIds.sort(), [1, 2]);
  } finally {
    resetChromeLocalEngine();
  }
});
