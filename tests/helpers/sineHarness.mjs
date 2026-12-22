// Boots zen-ai-tabs.uc.mjs against fake `window`, `document` and `Services` globals.
// The module runs on import, so each test file (its own process) can boot it once.
import { createDocument, settle } from './dom.mjs';
import { createZenWindowMock, makeTab } from './zenMock.mjs';

export { makeTab, settle };
export const PREF = 'extensions.zen-ai-tabs.';

export function setupSine({ prefs = {}, ids = ['zen-sidebar-foot-buttons', 'mainPopupSet', 'mainKeyset', 'mainCommandSet'] } = {}) {
  const doc = createDocument(ids);
  const xul = doc.createXULElement;
  doc.createXULElement = (tag) => {
    const el = xul(tag);
    if (tag === 'panel') {
      el.state = 'closed';
      el.openPopup = () => (el.state = 'open');
      el.hidePopup = () => (el.state = 'closed');
    }
    return el;
  };

  const win = createZenWindowMock();
  const listeners = {};
  const unload = [];
  Object.assign(win, {
    addEventListener: (type, fn) => (listeners[type] = fn),
    removeEventListener: (type) => delete listeners[type],
    addUnloadListener: (fn) => unload.push(fn),
  });

  const store = new Map(Object.entries(prefs).map(([k, v]) => [PREF + k, v]));
  const observers = [];
  const services = {
    prefs: {
      getStringPref: (k, d) => (store.has(k) ? store.get(k) : d),
      setStringPref: (k, v) => store.set(k, v),
      getBoolPref: (k, d) => (store.has(k) ? store.get(k) : d),
      setBoolPref: (k, v) => store.set(k, v),
      addObserver: (_p, o) => observers.push(o),
      removeObserver: () => {},
    },
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.Services = services;

  return {
    win,
    doc,
    services,
    listeners,
    unload,
    observers,
    store,
    $: (id) => doc.getElementById(`zen-ai-tabs-${id}`),
    pref: (k) => store.get(PREF + k),
    setPref: (k, v) => store.set(PREF + k, v),
    resetPrefs(next = {}) {
      store.clear();
      for (const [k, v] of Object.entries(next)) store.set(PREF + k, v);
    },
    // Replace all tabs, folders and groups with fresh ones.
    setTabs(...tabs) {
      win.gBrowser.tabs.length = 0;
      win.gBrowser.tabs.push(...tabs);
      win._folders.length = 0;
      win._plainGroups.length = 0;
      return tabs;
    },
    boot: async () => {
      await import('../../zen-ai-tabs.uc.mjs');
      await settle();
    },
  };
}
