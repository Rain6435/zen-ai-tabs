// Chrome-scope local AI pipeline for Zen Browser via EngineProcess.sys.mjs:
//   1. Embed tabs + existing groups with Mozilla/smart-tab-embedding (feature-extraction)
//   2. Merge matching ungrouped tabs into existing groups by cosine similarity
//   3. Cluster remaining tabs with Lance-Williams average-linkage agglomerative cosine clustering
//   4. Name each new cluster using Mozilla/smart-tab-topic (text2text-generation)
import { COLORS, MAX_NAME, ProviderError } from '../src/adapters/aiProvider.js';
import { extractDomainBase } from '../src/core/sanitize.js';

export const DEFAULT_CLUSTER_DISTANCE = 0.85;
export const DEFAULT_EXISTING_SIMILARITY = 0.22;

const CREATE_ENGINE_TIMEOUT_MS = 90000;
const RUN_ENGINE_TIMEOUT_MS = 60000;
const MAX_EMBED_CHARS = 1000;
const MAX_EMBED_CACHE = 500;
const MAX_NEW_GROUPS = 8;
const EXISTING_MARGIN = 0.04;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'how', 'from', 'that', 'this', 'your', 'you', 'are', 'was', 'were',
  'has', 'have', 'had', 'not', 'but', 'can', 'all', 'new', 'more', 'about', 'into', 'use', 'using',
  'what', 'why', 'when', 'where', 'who', 'which', 'com', 'org', 'net', 'edu', 'gov', 'www', 'http',
  'https', 'html', 'php', 'jsp', 'asp', 'page', 'home', 'index', 'welcome', 'login', 'sign', 'app',
]);

let embeddingEnginePromise = null;
let topicEnginePromise = null;
let embeddingQueue = Promise.resolve();
let topicQueue = Promise.resolve();
const embedCache = new Map();

export function resetChromeLocalEngine() {
  embeddingEnginePromise = null;
  topicEnginePromise = null;
  embeddingQueue = Promise.resolve();
  topicQueue = Promise.resolve();
  embedCache.clear();
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ProviderError(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function ensureMlEnabledPref(win) {
  try {
    if (!win?.Services?.prefs?.getBoolPref?.('browser.ml.enable', false)) {
      win?.Services?.prefs?.setBoolPref?.('browser.ml.enable', true);
    }
  } catch {
    /* ignore if pref is locked */
  }
}

function isRecoverableEngineError(err) {
  return /(Port does not exist|closed|not created|timed out|ActorDestroyed)/i.test(
    String(err?.message || err)
  );
}

function averageVectors(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (typeof rows[0] === 'number') return rows.slice();
  const dim = rows[0]?.length || 0;
  if (!dim) return null;
  const avg = new Array(dim).fill(0);
  let count = 0;
  for (const row of rows) {
    if (!row || row.length !== dim) continue;
    for (let i = 0; i < dim; i++) avg[i] += Number(row[i]) || 0;
    count++;
  }
  if (!count) return null;
  for (let i = 0; i < dim; i++) avg[i] /= count;
  return avg;
}

export function l2Normalize(vec) {
  if (!vec || !vec.length) return null;
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (!norm) return null;
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

export function poolEmbedding(raw) {
  if (!raw) return null;
  let vec = null;
  if (Array.isArray(raw?.[0]?.embedding)) {
    vec = averageVectors(raw[0].embedding);
  } else if (Array.isArray(raw?.embedding)) {
    vec = averageVectors(raw.embedding);
  } else if (Array.isArray(raw?.[0])) {
    vec = averageVectors(raw[0]);
  } else if (Array.isArray(raw)) {
    vec = averageVectors(raw);
  } else if (raw?.data && typeof raw.data.length === 'number') {
    const flat = Array.from(raw.data, (v) => Number(v) || 0);
    if (flat.length > 0) {
      const dims = Array.isArray(raw.dims) ? raw.dims : null;
      if (dims && dims.length === 3 && dims[1] > 1 && dims[2] > 0 && flat.length >= dims[1] * dims[2]) {
        const tokens = dims[1];
        const dim = dims[2];
        const rows = [];
        for (let t = 0; t < tokens; t++) {
          rows.push(flat.slice(t * dim, (t + 1) * dim));
        }
        vec = averageVectors(rows);
      } else {
        vec = flat;
      }
    }
  }
  return l2Normalize(vec);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

// Lance-Williams average-linkage hierarchical clustering over cosine distance (1 - cosineSim).
export function agglomerativeClusterCosine(vectors, distanceThreshold = DEFAULT_CLUSTER_DISTANCE) {
  const n = vectors.length;
  if (n === 0) return [];
  if (n === 1) return [[0]];

  const normed = vectors.map((v) => l2Normalize(v));
  const members = vectors.map((_, i) => [i]);
  const active = new Set(vectors.map((_, i) => i));
  const size = new Array(n).fill(1);
  const D = Array.from({ length: n }, () => new Array(n).fill(2));

  for (let i = 0; i < n; i++) {
    D[i][i] = 0;
    for (let j = i + 1; j < n; j++) {
      const dist = normed[i] && normed[j] ? 1 - cosineSimilarity(normed[i], normed[j]) : 2;
      D[i][j] = D[j][i] = dist;
    }
  }

  while (active.size > 1) {
    const act = [...active];
    let mi = -1;
    let mj = -1;
    let md = Infinity;
    for (let a = 0; a < act.length; a++) {
      for (let b = a + 1; b < act.length; b++) {
        const d = D[act[a]][act[b]];
        if (d < md) {
          md = d;
          mi = act[a];
          mj = act[b];
        }
      }
    }
    if (mi === -1 || md > distanceThreshold) break;

    const si = size[mi];
    const sj = size[mj];
    const denom = si + sj;
    for (const m of active) {
      if (m === mi || m === mj) continue;
      const mergedDist = (si * D[mi][m] + sj * D[mj][m]) / denom;
      D[mi][m] = D[m][mi] = mergedDist;
    }
    members[mi].push(...members[mj]);
    size[mi] = denom;
    active.delete(mj);
  }

  return [...active].map((id) => members[id]);
}

export function extractClusterKeywords(tabs, maxKeywords = 5, { minDocs = 2 } = {}) {
  const counts = new Map();
  for (const t of tabs || []) {
    const seenInTab = new Set();
    const titleTokens = String(t?.title || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
    for (const tok of titleTokens) {
      if (!seenInTab.has(tok)) {
        seenInTab.add(tok);
        counts.set(tok, (counts.get(tok) || 0) + 1);
      }
    }
    const domainBase = extractDomainBase(t?.domain || '');
    if (domainBase.length >= 3 && !STOPWORDS.has(domainBase) && !seenInTab.has(domainBase)) {
      seenInTab.add(domainBase);
      counts.set(domainBase, (counts.get(domainBase) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, df]) => df >= minDocs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxKeywords)
    .map(([word]) => word);
}

export function buildTopicPrompt(tabs) {
  const repTabs = (tabs || []).slice(0, 6);
  const keywords = extractClusterKeywords(repTabs, 5, { minDocs: 2 });
  const docs = repTabs
    .map((t) => String(t?.title || t?.domain || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (keywords.length) {
    return `Topic from keywords: ${keywords.join(', ')}. titles: \n${docs.join(' \n')}`;
  }
  return `Topic from keywords: titles: \n${docs.join(' \n')}`;
}

function cutAtDuplicateWords(phrase) {
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return phrase;
  const seen = new Set();
  for (let i = 0; i < words.length; i++) {
    let base = words[i].toLowerCase();
    if (base.length > 3 && base.endsWith('s')) base = base.slice(0, -1);
    if (seen.has(base)) return words.slice(0, i).join(' ');
    seen.add(base);
  }
  return words.join(' ');
}

function toTitleCase(str) {
  return str
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function cleanTopicLabel(rawText, fallbackTabs = []) {
  let label = String(rawText || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^[.:,;!?-]+|[.:,;!?-]+$/g, '')
    .trim();

  label = cutAtDuplicateWords(label);

  const lower = label.toLowerCase();
  if (!label || lower === 'none' || lower === 'adult content' || !/[a-z0-9]/i.test(label)) {
    const kws = extractClusterKeywords(fallbackTabs, 2, { minDocs: 1 });
    if (kws.length) {
      label = toTitleCase(kws.join(' '));
    } else {
      const counts = new Map();
      for (const t of fallbackTabs || []) {
        const base = extractDomainBase(t?.domain || '');
        if (base) counts.set(base, (counts.get(base) || 0) + 1);
      }
      const topBase = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Tabs';
      label = toTitleCase(topBase);
    }
  } else if (label === label.toLowerCase()) {
    label = toTitleCase(label);
  }

  return [...label].slice(0, MAX_NAME).join('').trim();
}

async function createEngineWithHubFallback(win, opts, hubs = ['huggingface', 'mozilla']) {
  ensureMlEnabledPref(win);
  const { createEngine } = win.ChromeUtils.importESModule(
    'chrome://global/content/ml/EngineProcess.sys.mjs'
  );
  let lastErr = null;
  for (const modelHub of hubs) {
    try {
      return await withTimeout(
        createEngine({ ...opts, modelHub }),
        CREATE_ENGINE_TIMEOUT_MS,
        `Local ML engine (${opts.modelId})`
      );
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new ProviderError(`Failed to initialize ML engine ${opts.modelId}`);
}

function getEmbeddingEngine(win) {
  if (!win?.ChromeUtils?.importESModule) {
    throw new ProviderError('ChromeUtils.importESModule is unavailable outside browser chrome scope.');
  }
  if (!embeddingEnginePromise) {
    embeddingEnginePromise = createEngineWithHubFallback(win, {
      taskName: 'feature-extraction',
      modelId: 'Mozilla/smart-tab-embedding',
      engineId: 'zen-ai-tabs-embedding',
    }).catch((err) => {
      embeddingEnginePromise = null;
      throw err;
    });
  }
  return embeddingEnginePromise;
}

function getTopicEngine(win) {
  if (!win?.ChromeUtils?.importESModule) {
    throw new ProviderError('ChromeUtils.importESModule is unavailable outside browser chrome scope.');
  }
  if (!topicEnginePromise) {
    topicEnginePromise = createEngineWithHubFallback(win, {
      taskName: 'text2text-generation',
      modelId: 'Mozilla/smart-tab-topic',
      engineId: 'zen-ai-tabs-topic',
      dtype: 'q8',
    }).catch((err) => {
      topicEnginePromise = null;
      throw err;
    });
  }
  return topicEnginePromise;
}

function runSerializedEmbedding(win, req) {
  const exec = async () => {
    const engine = await getEmbeddingEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local embedding inference');
  };
  const next = embeddingQueue.then(exec, exec).catch(async (err) => {
    if (!isRecoverableEngineError(err)) throw err;
    embeddingEnginePromise = null;
    const engine = await getEmbeddingEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local embedding inference');
  });
  embeddingQueue = next.catch(() => {});
  return next;
}

function runSerializedTopic(win, req) {
  const exec = async () => {
    const engine = await getTopicEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local topic naming');
  };
  const next = topicQueue.then(exec, exec).catch(async (err) => {
    if (!isRecoverableEngineError(err)) throw err;
    topicEnginePromise = null;
    const engine = await getTopicEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local topic naming');
  });
  topicQueue = next.catch(() => {});
  return next;
}

async function embedText(win, rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_EMBED_CHARS);
  if (!text) return null;
  if (embedCache.has(text)) {
    const hit = embedCache.get(text);
    embedCache.delete(text);
    embedCache.set(text, hit);
    return hit;
  }
  const res = await runSerializedEmbedding(win, {
    args: [[text]],
    options: { pooling: 'mean', normalize: true },
  });
  const vec = poolEmbedding(res);
  if (vec) {
    if (embedCache.size >= MAX_EMBED_CACHE) {
      const oldest = embedCache.keys().next().value;
      if (oldest !== undefined) embedCache.delete(oldest);
    }
    embedCache.set(text, vec);
  }
  return vec;
}

function buildEmbedInput(t) {
  const title = String(t?.title || '').trim();
  const domain = String(t?.domain || '').trim();
  if (domain && domain !== 'local' && title && !title.toLowerCase().includes(domain.toLowerCase())) {
    return `${title} (${domain})`;
  }
  return title || domain;
}

function normalizeExistingGroups(existingGroups = []) {
  const seen = new Set();
  const out = [];
  for (const item of existingGroups || []) {
    const name = typeof item === 'string' ? item.trim() : String(item?.name || '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const samples = Array.isArray(item?.sampleTitles) ? item.sampleTitles.filter(Boolean).slice(0, 6) : [];
    out.push({ name, sampleTitles: samples });
  }
  return out;
}

function computeCentroid(vectors) {
  if (!vectors.length) return null;
  const dim = vectors[0].length;
  const sum = new Array(dim).fill(0);
  for (const v of vectors) {
    for (let i = 0; i < dim; i++) sum[i] += v[i];
  }
  return l2Normalize(sum);
}

export async function classifyChromeLocal(
  compressed,
  existingGroups = [],
  {
    win = globalThis,
    clusterDistance = DEFAULT_CLUSTER_DISTANCE,
    existingSimilarity = DEFAULT_EXISTING_SIMILARITY,
  } = {}
) {
  if (!Array.isArray(compressed) || compressed.length === 0) {
    return { groups: [] };
  }

  const normalizedExisting = normalizeExistingGroups(existingGroups);

  // Embed all eligible tabs sequentially through the serialized runner.
  const tabEntries = [];
  for (const t of compressed) {
    const vec = await embedText(win, buildEmbedInput(t));
    tabEntries.push({ tab: t, vec });
  }

  const mergedByGroup = new Map(); // groupName -> number[]
  const remaining = [];

  // Phase 1: Match tabs into existing groups using group name + sample member tabs.
  if (normalizedExisting.length > 0) {
    const existingVectors = [];
    for (const g of normalizedExisting) {
      const vecs = [];
      for (const text of [g.name, ...g.sampleTitles]) {
        const v = await embedText(win, text);
        if (v) vecs.push(v);
      }
      if (vecs.length) existingVectors.push({ name: g.name, vecs });
    }

    for (const entry of tabEntries) {
      if (!entry.vec || !existingVectors.length) {
        remaining.push(entry);
        continue;
      }
      let best = null;
      let second = null;
      for (const g of existingVectors) {
        let maxSim = -1;
        for (const gv of g.vecs) {
          const sim = cosineSimilarity(entry.vec, gv);
          if (sim > maxSim) maxSim = sim;
        }
        if (!best || maxSim > best.score) {
          second = best;
          best = { name: g.name, score: maxSim };
        } else if (!second || maxSim > second.score) {
          second = { name: g.name, score: maxSim };
        }
      }
      if (best && best.score >= existingSimilarity && (!second || best.score - second.score >= EXISTING_MARGIN)) {
        if (!mergedByGroup.has(best.name)) mergedByGroup.set(best.name, []);
        mergedByGroup.get(best.name).push(entry.tab.id);
      } else {
        remaining.push(entry);
      }
    }
  } else {
    remaining.push(...tabEntries);
  }

  // Phase 2: Cluster remaining ungrouped tabs with average-linkage agglomerative cosine clustering.
  const embeddable = remaining.filter((e) => e.vec);
  const rawClusters = agglomerativeClusterCosine(
    embeddable.map((e) => e.vec),
    clusterDistance
  );

  const clusters = rawClusters
    .filter((indices) => indices.length >= 2)
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_NEW_GROUPS);

  // Phase 3: Name each new cluster via Mozilla/smart-tab-topic.
  const outByLower = new Map();
  const orderedGroups = [];

  for (const [name, tabIds] of mergedByGroup.entries()) {
    const rec = { name, tabIds: [...tabIds] };
    outByLower.set(name.toLowerCase(), rec);
    orderedGroups.push(rec);
  }

  for (const indices of clusters) {
    const members = indices.map((idx) => embeddable[idx]);
    const centroid = computeCentroid(members.map((m) => m.vec));
    const sortedTabs = [...members]
      .sort((a, b) => cosineSimilarity(b.vec, centroid) - cosineSimilarity(a.vec, centroid))
      .map((m) => m.tab);

    const prompt = buildTopicPrompt(sortedTabs);
    let generatedText = '';
    try {
      const res = await runSerializedTopic(win, {
        args: [prompt],
        options: { max_length: 10 },
      });
      generatedText = Array.isArray(res)
        ? res[0]?.generated_text ?? ''
        : res?.generated_text ?? '';
    } catch {
      generatedText = '';
    }

    const name = cleanTopicLabel(generatedText, sortedTabs);
    const key = name.toLowerCase();
    const tabIds = sortedTabs.map((t) => t.id);

    if (outByLower.has(key)) {
      outByLower.get(key).tabIds.push(...tabIds);
    } else {
      const rec = { name, tabIds };
      outByLower.set(key, rec);
      orderedGroups.push(rec);
    }
  }

  return {
    groups: orderedGroups.map((g, i) => ({
      name: g.name,
      color: COLORS[i % COLORS.length],
      tabIds: g.tabIds,
    })),
  };
}
