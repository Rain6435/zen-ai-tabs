import test from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../src/core/rules.js';
import * as s from '../src/core/sanitize.js';

test('parseRules accepts both arrows and skips malformed lines', () => {
  const parsed = rules.parseRules(
    '# c\n\n-> x\nnoarrow\na.com ->\n   -> y\na.com -> [red]\n , -> Empty\ntitle: -> T\nhttps://B.com/x => B [nope]; title:Inv -> C => d [red]\ny -> z'
  );
  assert.deepEqual(parsed.map((r) => r.name), ['B', 'C => d', 'z']);
  assert.equal(parsed[0].color, null);
  assert.equal(parsed[0].matchers[0].value, 'b.com');
});

test('applyRules matches wildcard, title and url hint', () => {
  const tabs = [
    { id: 1, domain: 'x.atl.net', title: 'a' },
    { id: 2, domain: 'atl.net', title: 'b' },
    { id: 3, domain: 'q.com', urlHint: 'invoice' },
    { id: 4, domain: '', title: '' },
    { id: 5, domain: 'sub.g.com' },
  ];
  const parsed = rules.parseRules('*.atl.net -> Work\ntitle:invoice -> Fin [red]\ng.com -> work');
  const res = rules.applyRules(tabs, ['WORK', { name: 'Other' }, null], parsed);
  assert.deepEqual(res.matchedGroups.map((g) => [g.name, g.tabIds]), [['WORK', [1, 2, 5]], ['Fin', [3]]]);
  assert.deepEqual(res.remaining.map((t) => t.id), [4]);
  assert.deepEqual(rules.applyRules(null, null, 'a -> b'), { matchedGroups: [], remaining: [] });
  assert.equal(rules.applyRules(tabs, null, 'zzz.com -> Z').remaining.length, 5);
  assert.equal(rules.applyRules(tabs).remaining.length, 5);
});

test('mergeGroupPlans dedupes names and ids', () => {
  const out = rules.mergeGroupPlans(
    [{ name: 'A', tabIds: [1], fromRule: true }, { name: '', tabIds: [2] }, { name: 'none' }],
    [{ name: 'a', tabIds: [1, 3] }, { name: 'B', tabIds: [1] }, { name: 'C', color: 'red', tabIds: [4], workspace: 'W' }]
  );
  assert.deepEqual(out.map((g) => [g.name, g.tabIds]), [['A', [1, 3]], ['C', [4]]]);
  assert.equal(out[1].workspace, 'W');
  assert.deepEqual(rules.mergeGroupPlans(), []);
});

test('duplicate detection normalises urls and picks which tab to keep', () => {
  assert.equal(rules.normalizeUrlForDedup(' junk '), 'junk');
  assert.equal(rules.normalizeUrlForDedup(null), '');
  assert.equal(rules.normalizeUrlForDedup('about:blank'), 'about:blank');
  assert.equal(rules.normalizeUrlForDedup('http://www.A.com:8080/p/?b=2&a=1&ref=x#h'), 'http://a.com:8080/p?a=1&b=2');
  const tabs = [
    null,
    { id: 0, url: 'about:blank' },
    { id: 1, url: 'https://a.com', discarded: true },
    { id: 2, url: 'https://a.com/', discarded: false },
    { id: 3, url: 'https://a.com', pending: false },
    { id: 4, url: 'https://only.com' },
  ];
  assert.equal(rules.findDuplicateTabs(tabs).duplicates[0].keepId, 2);
  for (const activeId of [1, 3]) {
    assert.equal(rules.findDuplicateTabs(tabs, { activeId }).duplicates[0].keepId, activeId);
    assert.equal(rules.findDuplicateTabs([...tabs].reverse(), { activeId }).duplicates[0].keepId, activeId);
  }
  assert.deepEqual(rules.findDuplicateTabs().closeIds, []);
});

test('feedback store is bounded and symmetric', () => {
  assert.deepEqual(rules.normalizeFeedback('{bad'), { cannotLink: [], mustLink: [] });
  assert.deepEqual(rules.normalizeFeedback('{"mustLink":["a",1],"cannotLink":["b"]}'), { cannotLink: ['b'], mustLink: ['a'] });
  assert.equal(rules.tabSignature({ url: 'https://x.com/a', title: 'T' }), 't|x.com');
  assert.equal(rules.tabSignature({}), 'local|local');
  let st = rules.recordUndoFeedback({ mustLink: ['a::b'] }, [null, ['x'], ['b', 'a', 'a', '']], 1);
  assert.deepEqual(st, { cannotLink: ['a::b'], mustLink: [] });
  st = rules.recordUndoFeedback(st, [['a', 'b']]);
  assert.deepEqual(st.cannotLink, ['a::b']);
  st = rules.recordUndoFeedback(st, [['c', 'd']], 1);
  assert.deepEqual(st.cannotLink, ['c::d']);
  assert.deepEqual(rules.recordUndoFeedback(null).cannotLink, []);
  assert.deepEqual(rules.recordMoveFeedback(null, ''), { cannotLink: [], mustLink: [] });
  st = rules.recordMoveFeedback(st, 'm', ['m', '', 'p'], ['m', '', 'o']);
  assert.deepEqual(st.mustLink, ['m::p']);
  assert.deepEqual(st.cannotLink, ['c::d', 'm::o']);
  assert.deepEqual(rules.recordMoveFeedback(st, 'm').mustLink, ['m::p']);
  const set = rules.feedbackPairSet(st);
  assert.ok(set.mustLink.has(set.pairKey('p', 'm')));
});

test('sanitize helpers', () => {
  assert.equal(s.cleanDomain('about:config'), 'about');
  assert.equal(s.cleanDomain('junk'), 'local');
  assert.equal(s.extractDomainBase(''), '');
  assert.equal(s.extractDomainBase('localhost'), 'localhost');
  assert.equal(s.extractDomainBase('www.bbc.co.uk'), 'bbc');
  assert.equal(s.extractDomainBase('a.example.com'), 'example');
  assert.equal(s.cleanTitle('Page - Example - Example', 'example.com'), 'Page');
  assert.equal(s.cleanTitle('Page - Other', 'example.com'), 'Page - Other');
  assert.equal(s.cleanTitle(null, 'd'), 'd');
  assert.equal(s.cleanTitle('x'.repeat(100), 'd').length, 80);
  assert.equal(s.extractUrlHint('junk'), '');
  assert.equal(s.extractUrlHint('about:blank'), '');
  assert.equal(s.extractUrlHint('file:///tmp/My_report-v2.pdf'), 'My report v2');
  assert.equal(s.extractUrlHint('file:///'), '');
  assert.equal(
    s.extractUrlHint('https://a.com/a/12345/deadbeef00/0123456789abcdef0123/docs/rust-rust/x.html?q=tokio+async&k='),
    'tokio async rust'
  );
  assert.equal(s.extractUrlHint('https://a.com/bad%E0%A4%A/thing'), 'bad%E0%A4%A thing');
  assert.equal(s.extractUrlHint(`https://a.com/${'z'.repeat(40)}`), '');
  assert.deepEqual(s.compressTabs([{ id: 1, url: 'https://a.com/', title: 'T' }]), [{ id: 1, domain: 'a.com', title: 'T' }]);
  const tabs = [
    { url: 'https://a', groupId: -1 },
    { url: 'https://b', groupId: 3 },
    { url: 'https://c', cookieStoreId: 'firefox-container-1' },
    { url: 'https://d', pinned: true },
    { url: 'https://e', hidden: true },
    { url: 'about:blank' },
    {},
    { url: 'https://f', cookieStoreId: 'firefox-default' },
  ];
  assert.equal(s.selectEligibleTabs(tabs).length, 3);
  assert.equal(s.selectEligibleTabs(tabs, { includeGrouped: true, includeContainers: false }).length, 3);
});
