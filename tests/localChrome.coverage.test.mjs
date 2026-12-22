import test from 'node:test';
import assert from 'node:assert/strict';
import * as ml from '../zen/localChrome.mjs';
import { tabSignature } from '../src/core/rules.js';

test.beforeEach(() => ml.resetChromeLocalEngine());

// Words of the form "kN" select a one-hot axis, so tests control which texts are similar.
const axis = (text) => {
  const v = new Array(16).fill(0);
  v[Number(text.match(/\bk(\d+)/)?.[1] ?? 15)] = 1;
  return v;
};
function mlWin({ embed, topic, critic, create } = {}) {
  const run = {
    'feature-extraction': embed ?? (async (req) => ({ embedding: axis(req.args[0][0]) })),
    'text2text-generation': topic ?? (async () => [{ generated_text: 'Label' }]),
    'text-generation': critic ?? (async () => [{ generated_text: 'YES' }]),
  };
  return {
    ChromeUtils: {
      importESModule: () => ({
        createEngine: async (opts) => {
          await create?.(opts);
          return { run: (req) => run[opts.taskName](req, opts) };
        },
      }),
    },
  };
}
const tab = (id, k, extra = {}) => ({ id, domain: 'site.com', title: `k${k} topic${id}`, ...extra });
const classify = (tabs, existing = [], opts = {}) => ml.classifyChromeLocal(tabs, existing, { profile: 'fast', ...opts });
const ids = (res) => res.groups.map((g) => [...g.tabIds].sort((a, b) => a - b));

test('vector helpers reject unusable input', () => {
  for (const raw of [null, [], [[]], [[[]]], { embedding: [] }, { data: [] }, {}, [0, 0], [[1], null, [1, 2]].slice(1, 1)]) {
    assert.equal(ml.poolEmbedding(raw), null);
  }
  assert.deepEqual(ml.poolEmbedding([[[0, 1], null, [1]]]), [0, 1]);
  assert.equal(ml.poolEmbedding([null, null]), null);
  assert.deepEqual(ml.poolEmbedding({ data: [3, 4], dims: [1, 2] }), [0.6, 0.8]);
  assert.equal(ml.poolEmbedding({ data: [1, 0, 1, 0], dims: [1, 2, 2] }).length, 2);
  assert.deepEqual(ml.poolEmbedding({ embedding: [3, 0] }), [1, 0]);
  assert.deepEqual(ml.poolEmbedding([[0, 2]]), [0, 1]);
  assert.deepEqual(ml.poolEmbedding([0, 2]), [0, 1]);
  assert.deepEqual(ml.poolEmbedding({ data: [0, 'x', 2] }), [0, 0, 1]);
  assert.equal(ml.l2Normalize(null), null);
  assert.equal(ml.l2Normalize([0]), null);
  assert.equal(ml.cosineSimilarity(null, [1]), 0);
  assert.equal(ml.cosineSimilarity([1], null), 0);
  assert.equal(ml.cosineSimilarity([1], [1, 2]), 0);
  assert.equal(ml.cosineSimilarity([1], [1]), 1);
  assert.equal(ml.cosineSimilarity([], []), 0);
  assert.equal(ml.cosineSimilarity([0], [0]), 0);
});

test('clustering handles trivial and degenerate input', () => {
  assert.deepEqual(ml.agglomerativeClusterCosine([]), []);
  assert.deepEqual(ml.agglomerativeClusterCosine([[1]]), [[0]]);
  assert.deepEqual(ml.agglomerativeClusterCosine([[0], [1]]), [[0], [1]]);
  assert.deepEqual(ml.agglomerativeClusterCosine([[1], [1]]), [[0, 1]]);
  assert.deepEqual(ml.agglomerativeClusterMatrix([], 0), []);
  assert.deepEqual(ml.agglomerativeClusterMatrix([[0, Infinity], [Infinity, 0]], Infinity), [[0], [1]]);
  const spaces = [{ vecs: [[1], null], mu: 0, sd: 1 }];
  assert.equal(ml.fusedDistanceMatrix(spaces, 2, ['a', 'b'], {})[0][1], 99);
});

test('keyword, prompt, label and input builders tolerate missing fields', () => {
  assert.deepEqual(ml.extractClusterKeywords(null), []);
  assert.deepEqual(ml.extractClusterKeywords([{ domain: 'the.com' }, {}]), []);
  assert.equal(ml.buildTopicPrompt(null), 'Topic from keywords: titles: \n');
  const prompt = ml.buildTopicPrompt([
    { title: 'Short', urlHint: 'extra words' },
    { urlHint: 'only hint' },
    { title: 'Short', urlHint: 'short' },
    { domain: 'd.com' },
    {},
  ]);
  assert.match(prompt, /Short \(extra words\) \nonly hint \nShort \nd\.com/);
  assert.equal(ml.cleanTopicLabel(null), 'Tabs');
  assert.equal(ml.cleanTopicLabel('!!', [{ domain: 'the.com' }, { domain: 'the.com' }, { domain: 'www.org' }, {}]), 'The');
  assert.equal(ml.cleanTopicLabel('', null), 'Tabs');
  assert.equal(ml.cleanTopicLabel('Abcdefghijklmnopqrstuvwxyz'), 'Abcdefghijklmnopqr');
  assert.equal(ml.buildEmbedInput(null), '');
  assert.equal(ml.buildEmbedInput({ domain: 'a.com' }), 'a.com');
  assert.equal(ml.buildEmbedInput({ title: 'T', domain: 'local', urlHint: 't', snippet: 's' }), 'T: s');
  assert.equal(ml.buildEmbedInput({ title: 'On a.com', domain: 'a.com', urlHint: 'new', snippet: 'On a.com' }), 'On a.com - new');
  assert.equal(ml.isGenericTab(null), true);
  assert.equal(ml.isGenericTab({ urlHint: 'rust' }), false);
  assert.equal(ml.isGenericTab({ snippet: 'alpha beta gamma delta epsilon zeta' }), false);
});

test('empty input and missing chrome scope', async () => {
  assert.deepEqual(await ml.classifyChromeLocal(), { groups: [] });
  assert.deepEqual(await ml.classifyChromeLocal([]), { groups: [] });
  await assert.rejects(ml.classifyChromeLocal([tab(1, 1)]), /outside browser chrome/);
});

test('engine creation failures propagate and can be retried', async () => {
  const locked = mlWin({ create: async () => { throw new Error('hub down'); } });
  locked.Services = { prefs: { getBoolPref: () => { throw new Error('locked'); } } };
  await assert.rejects(classify([tab(1, 1)], [], { win: locked }), /hub down/);
  await assert.rejects(classify([tab(1, 1)], [], { win: locked }), /hub down/);
});

test('optional models that fail are skipped and stay skipped', async () => {
  let creates = 0;
  const win = mlWin({
    create: async (opts) => {
      if (opts.modelId !== 'Mozilla/smart-tab-embedding' && opts.taskName === 'feature-extraction') {
        creates++;
        throw new Error('no model');
      }
    },
  });
  const tabs = [tab(1, 1), tab(2, 1)];
  for (let i = 0; i < 2; i++) {
    const res = await ml.classifyChromeLocal(tabs, [], { win, profile: 'unknown', clusterZ: -1, existingZ: -1 });
    assert.deepEqual(ids(res), [[1, 2]]);
  }
  assert.equal(creates, 6);
});

test('non-recoverable inference errors surface, even without a message', async () => {
  for (const err of [new Error('bad input'), 'bad input']) {
    ml.resetChromeLocalEngine();
    await assert.rejects(classify([tab(1, 1)], [], { win: mlWin({ embed: async () => { throw err; } }) }));
  }
});

test('unusable embeddings and empty texts are ignored; old cache entries are evicted', async () => {
  const res = await classify([{ id: 1 }, tab(2, 1)], [], { win: mlWin({ embed: async () => null }) });
  assert.deepEqual(res.groups, []);
  ml.resetChromeLocalEngine();
  const win = mlWin();
  const many = Array.from({ length: 90 }, (_, g) => ({ name: `g${g}`, sampleTitles: [1, 2, 3, 4, 5, 6].map((n) => `s${g}-${n}`) }));
  await classify([tab(1, 1)], many, { win });
  await classify([tab(1, 1)], many.slice(0, 1), { win });
});

test('existing groups and workspaces are matched with a margin', async () => {
  const debug = [];
  const tabs = [tab(1, 1), tab(2, 1), tab(3, 2), tab(4, 3), tab(5, 3), tab(6, 4), tab(7, 4)];
  const existing = ['k1 alpha', 'K1 ALPHA', '', null, { name: 'k2 beta', sampleTitles: ['', 'k2 x'] }, { name: 'k9 one' }, { name: 'k9 two' }];
  const res = await classify(tabs, existing, {
    win: mlWin({ topic: async (req) => ({ generated_text: req.args[0].includes('k3') ? 'Third' : 'k1 alpha' }) }),
    workspaces: [{ name: 'k4 work' }, { name: 'k8 other' }],
    onDebug: (d) => debug.push(d),
  });
  assert.deepEqual(res.groups.map((g) => [g.name, g.workspace]), [['k1 alpha', 'k4 work'], ['k2 beta', undefined], ['Third', undefined]]);
  assert.deepEqual(ids(res), [[1, 2, 6, 7], [3], [4, 5]]);
  assert.equal(debug.length, 1);

  ml.resetChromeLocalEngine();
  const tie = await classify([tab(1, 9), tab(2, 9)], ['k9 one', 'k9 two'], { win: mlWin(), workspaces: ['k9 a', 'k9 b'] });
  assert.equal(tie.groups[0].name, 'Label');
  assert.equal(tie.groups[0].workspace, undefined);
});

test('clusters sharing a label merge and keep the first workspace', async () => {
  const tabs = [tab(1, 1), tab(2, 1), tab(3, 2), tab(4, 2), tab(5, 3), tab(6, 3)];
  const res = await classify(tabs, [], { win: mlWin(), workspaces: [{ name: 'k1 w' }, { name: 'k2 w' }] });
  assert.equal(res.groups.length, 1);
  assert.equal(res.groups[0].workspace, 'k1 w');
  assert.equal(res.groups[0].tabIds.length, 6);
});

test('topic naming handles every reply shape and failures', async () => {
  const tabs = [tab(1, 1), tab(2, 1)];
  for (const reply of [[{}], [], {}, undefined, { generated_text: 'Named' }]) {
    ml.resetChromeLocalEngine();
    const res = await classify(tabs, [], { win: mlWin({ topic: async () => reply }) });
    assert.equal(res.groups.length, 1);
  }
  for (const err of [new Error('broken'), new Error('ActorDestroyed')]) {
    ml.resetChromeLocalEngine();
    const res = await classify(tabs, [], { win: mlWin({ topic: async () => { throw err; } }) });
    assert.equal(res.groups.length, 1);
  }
});

test('feedback adjusts which tabs cluster', async () => {
  const tabs = [tab(1, 1), tab(2, 1), tab(3, 2), tab(4, 3), tab(5, 4)];
  const key = (a, b) => [tabSignature(a), tabSignature(b)].sort().join('::');
  const res = await classify(tabs, [], {
    win: mlWin(),
    clusterZ: -0.9,
    feedback: { cannotLink: [key(tabs[0], tabs[1])], mustLink: [key(tabs[2], tabs[3])] },
  });
  assert.deepEqual(ids(res), [[3, 4]]);
});

test('critic removes outliers from loose clusters', async () => {
  const loosePair = [tab(1, 1), tab(2, 2)];
  const loose = [tab(1, 1), tab(2, 2), tab(3, 3), tab(4, 4)];
  const audit = async (tabs, critic) => {
    ml.resetChromeLocalEngine();
    return ids(await classify(tabs, [], { win: mlWin({ critic }), llmCritic: true, clusterZ: 1000 }));
  };
  const reply = (r) => async () => r;
  const fail = (message) => async () => { throw new Error(message); };
  assert.deepEqual(await audit(loosePair, reply([{ generated_text: 'No.' }])), []);
  assert.deepEqual(await audit(loosePair, reply({ generated_text: [{ content: 'yes' }] })), [[1, 2]]);
  assert.deepEqual(await audit(loosePair, reply({ generated_text: [{}] })), [[1, 2]]);
  assert.deepEqual(await audit(loosePair, reply(undefined)), [[1, 2]]);
  assert.deepEqual(await audit(loosePair, fail('bad')), [[1, 2]]);
  assert.deepEqual(await audit(loosePair, fail('closed')), [[1, 2]]);
  assert.equal((await audit(loose, reply([{ generated_text: 'no' }])))[0].length, 2);
  assert.equal((await audit(loose, reply([{}])))[0].length, 4);
  assert.equal((await audit(loose, fail('bad')))[0].length, 4);
  assert.equal((await audit([tab(1, 1), tab(2, 1), tab(3, 1)], fail('unused')))[0].length, 3);
  const none = await classify([tab(1, 1)], [], { win: mlWin(), llmCritic: true });
  assert.deepEqual(none.groups, []);
});

test('critic stops after its call budget', async () => {
  let calls = 0;
  const win = mlWin({ critic: async () => (calls++, [{ generated_text: 'no' }]) });
  // Each pair shares no axis, so feedback must-links are what form the eight loose clusters.
  const tabs = Array.from({ length: 16 }, (_, i) => tab(i + 1, i));
  const key = (a, b) => [tabSignature(a), tabSignature(b)].sort().join('::');
  const mustLink = [];
  for (let i = 0; i < 16; i += 2) mustLink.push(key(tabs[i], tabs[i + 1]));
  await classify(tabs, [], { win, llmCritic: true, clusterZ: -0.9, feedback: { mustLink } });
  await classify(tabs, [], { win, llmCritic: true, clusterZ: 1000 });
  assert.ok(calls <= 12);
});

test('naming and auditing survive losing chrome scope after embeddings are cached', async () => {
  const tabs = [tab(1, 1), tab(2, 2)];
  await classify(tabs, null, { win: mlWin(), clusterZ: -100 });
  const res = await classify(tabs, null, { win: {}, clusterZ: 1000, llmCritic: true });
  assert.deepEqual(ids(res), [[1, 2]]);
});

test('single tab classification', async () => {
  const win = mlWin();
  assert.equal(await ml.classifySingleTabLocal(null, ['a']), null);
  assert.equal(await ml.classifySingleTabLocal(tab(1, 1), []), null);
  assert.equal(await ml.classifySingleTabLocal(tab(1, 1), null), null);
  assert.equal(await ml.classifySingleTabLocal({ id: 1, title: 'Inbox' }, ['a']), null);
  assert.equal(await ml.classifySingleTabLocal(tab(1, 1), ['k1 g', 'k2 g'], { win, profile: 'fast' }), 'k1 g');
  assert.equal(await ml.classifySingleTabLocal(tab(1, 5), ['k1 g', 'k2 g'], { win, profile: 'fast' }), null);
});

test('failed topic and critic engines fall back gracefully', async () => {
  const win = mlWin({
    create: async (opts) => {
      if (opts.taskName !== 'feature-extraction') throw new Error('unavailable');
    },
  });
  const res = await classify([tab(1, 1), tab(2, 2)], [], { win, clusterZ: 1000, llmCritic: true });
  assert.deepEqual(ids(res), [[1, 2]]);
});

test('a hung inference times out', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const running = new Promise((resolve) => (started = resolve));
  const win = mlWin({ embed: () => (started(), new Promise(() => {})) });
  const pending = assert.rejects(classify([tab(1, 1)], [], { win }), /timed out after 60000 ms/);
  await running;
  // The timeout recovers once by recreating the engine, so two deadlines have to pass.
  let settled = false;
  pending.then(() => (settled = true), () => (settled = true));
  while (!settled) {
    ctx.mock.timers.tick(60000);
    await new Promise((r) => setImmediate(r));
  }
  await pending;
});
