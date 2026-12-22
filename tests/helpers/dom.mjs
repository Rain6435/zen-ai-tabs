// A very small DOM: just what popup.js and zen-ai-tabs.uc.mjs touch.
export class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag;
    this.ownerDocument = doc;
    this.children = [];
    this.parent = null;
    this.attrs = new Map();
    this.listeners = {};
    this.dataset = {};
    this.style = {};
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.className = '';
    this.id = '';
    this._text = '';
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.replaceChildren();
    this._text = String(v);
  }
  setAttribute(k, v) {
    this.attrs.set(k, v);
    if (k === 'id') this.id = v;
    if (k === 'value') this.value = v;
    if (k === 'type') this.type = v;
    if (k === 'checked') this.checked = true;
    if (k === 'hidden') this.hidden = true;
  }
  getAttribute(k) {
    return this.attrs.get(k) ?? null;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
  appendChild(node) {
    node.remove();
    node.parent = this;
    this.children.push(node);
    return node;
  }
  insertBefore(node, ref) {
    node.remove();
    node.parent = this;
    this.children.splice(this.children.indexOf(ref), 0, node);
    return node;
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  replaceChildren() {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this._text = '';
  }
  matches(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.className.split(' ').includes(sel.slice(1));
    return this.tagName === 'input' && this.type === 'checkbox';
  }
  querySelectorAll(sel) {
    return this.children.flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]);
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  // Runs every listener and waits for async ones.
  async emit(type, event = {}) {
    await Promise.all((this.listeners[type] || []).map((fn) => fn({ target: this, ...event })));
  }
}

export function createDocument(ids = []) {
  const doc = {
    createElement: (tag) => new FakeElement(tag, doc),
    createElementNS: (_ns, tag) => new FakeElement(tag, doc),
    createXULElement: (tag) => new FakeElement(tag, doc),
    createTextNode: (text) => Object.assign(new FakeElement('#text', doc), { _text: text }),
    getElementById: (id) => doc.documentElement.querySelector(`#${id}`),
  };
  doc.documentElement = new FakeElement('html', doc);
  for (const id of ids) {
    const el = doc.createElement('div');
    el.id = id;
    doc.documentElement.appendChild(el);
  }
  return doc;
}

export const settle = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
