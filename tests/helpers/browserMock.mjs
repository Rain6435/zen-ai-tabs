// Minimal WebExtension `browser` global backed by plain arrays.
export function createBrowser({ tabs = [], groups = [], settings } = {}) {
  const storage = settings ? { settings } : {};
  const listeners = {};
  let nextGroupId = 100;
  const event = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
  const browser = {
    listeners,
    storageData: storage,
    tabList: tabs.map((t, i) => ({ windowId: 1, index: i, groupId: -1, title: `T${t.id}`, ...t })),
    groupList: groups.map((g) => ({ windowId: 1, color: 'blue', title: '', collapsed: false, ...g })),
    discarded: [],
    removed: [],
    storage: {
      local: {
        async get(key) {
          return key in storage ? { [key]: structuredClone(storage[key]) } : {};
        },
        async set(obj) {
          Object.assign(storage, structuredClone(obj));
        },
      },
    },
    tabs: {
      onCreated: event('created'),
      onUpdated: event('updated'),
      async query({ windowId }) {
        return browser.tabList.filter((t) => t.windowId === windowId).map((t) => ({ ...t }));
      },
      async group({ tabIds, groupId, createProperties }) {
        const gid = groupId ?? nextGroupId++;
        if (groupId == null) {
          browser.groupList.push({ id: gid, windowId: createProperties.windowId, title: '', color: 'blue', collapsed: false });
        }
        for (const t of browser.tabList) if (tabIds.includes(t.id)) t.groupId = gid;
        return gid;
      },
      async ungroup(ids) {
        for (const t of browser.tabList) if (ids.includes(t.id)) t.groupId = -1;
      },
      async move(id, { index }) {
        browser.tabList.find((t) => t.id === id).index = index;
      },
      async discard(ids) {
        browser.discarded.push(...ids);
      },
      async remove(ids) {
        browser.removed.push(...ids);
      },
    },
    tabGroups: {
      async query({ windowId }) {
        return browser.groupList.filter((g) => g.windowId === windowId).map((g) => ({ ...g }));
      },
      async update(id, props) {
        Object.assign(browser.groupList.find((g) => g.id === id), props);
      },
    },
    runtime: { onMessage: event('message') },
  };
  return browser;
}
