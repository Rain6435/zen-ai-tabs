// Chrome-scope local AI provider for Zen Browser via EngineProcess.sys.mjs.
// Forces browser.ml.enable = true and shares candidate/assembly helpers with localFirefox.js.
import { ProviderError } from '../src/adapters/aiProvider.js';
import { buildCandidateLabels, assembleLocalGroups, readScores } from '../src/adapters/localFirefox.js';

const ENGINE_TIMEOUT_MS = 60000;
let enginePromise = null;

export function resetChromeLocalEngine() {
  enginePromise = null;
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

function getOrCreateEngine(win) {
  if (!win?.ChromeUtils?.importESModule) {
    throw new ProviderError('ChromeUtils.importESModule is unavailable outside browser chrome scope.');
  }
  if (enginePromise) return enginePromise;
  enginePromise = (async () => {
    ensureMlEnabledPref(win);
    const { createEngine } = win.ChromeUtils.importESModule(
      'chrome://global/content/ml/EngineProcess.sys.mjs'
    );
    return withTimeout(
      createEngine({
        taskName: 'zero-shot-classification',
        engineId: 'zen-ai-tabs-zsc',
      }),
      ENGINE_TIMEOUT_MS,
      'Local ML engine initialization'
    );
  })().catch((err) => {
    enginePromise = null;
    throw err;
  });
  return enginePromise;
}

export async function classifyChromeLocal(compressed, existingNames = [], { win = globalThis } = {}) {
  const labels = buildCandidateLabels(existingNames);
  const scored = [];

  for (const t of compressed) {
    const req = {
      args: [`${t.domain}: ${t.title}`, labels],
      options: { multi_label: true },
    };
    let res;
    try {
      const engine = await getOrCreateEngine(win);
      res = await withTimeout(engine.run(req), ENGINE_TIMEOUT_MS, 'Local ML inference');
    } catch (e) {
      if (!/(Port does not exist|closed|not created|timed out)/i.test(String(e?.message || e))) {
        throw e;
      }
      enginePromise = null;
      const engine = await getOrCreateEngine(win);
      res = await withTimeout(engine.run(req), ENGINE_TIMEOUT_MS, 'Local ML inference');
    }
    const { labels: outLabels, scores } = readScores(res);
    if (!scores.length) continue;
    scored.push({ tabId: t.id, label: outLabels[0], score: scores[0] });
  }

  return assembleLocalGroups(scored, existingNames);
}
