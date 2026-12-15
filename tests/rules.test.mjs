import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRules,
  applyRules,
  mergeGroupPlans,
  normalizeUrlForDedup,
  findDuplicateTabs,
  tabSignature,
  recordUndoFeedback,
  recordMoveFeedback,
  feedbackPairSet,
} from '../src/core/rules.js';

test('parseRules & applyRules match domains, wildcards, title keywords, and colors', () => {
  const text = `
    # comment
    github.com, *.atlassian.net -> 💻 Work [cyan]
    title:invoice, docs.google.com => Billing [green]
  `;
  const rules = parseRules(text);
  assert.equal(rules.length, 2);
  assert.equal(rules[0].color, 'cyan');
  assert.equal(rules[1].matchers[0].kind, 'title');

  const tabs = [
    { id: 1, domain: 'github.com', title: 'PR #42' },
    { id: 2, domain: 'foo.atlassian.net', title: 'ENG-101' },
    { id: 3, domain: 'stripe.com', title: 'Monthly Invoice PDF' },
    { id: 4, domain: 'nytimes.com', title: 'World News' },
  ];
  const { matchedGroups, remaining } = applyRules(tabs, [{ name: '💻 Work' }], text);
  assert.equal(matchedGroups.length, 2);
  assert.deepEqual(matchedGroups[0].tabIds, [1, 2]);
  assert.equal(matchedGroups[0].color, 'cyan');
  assert.deepEqual(matchedGroups[1].tabIds, [3]);
  assert.deepEqual(remaining.map((t) => t.id), [4]);

  const merged = mergeGroupPlans(matchedGroups, [
    { name: '💻 Work', color: 'blue', tabIds: [5] },
    { name: 'News', color: 'red', tabIds: [4, 6] },
  ]);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0].tabIds, [1, 2, 5]);
});

test('findDuplicateTabs normalizes tracking params and preserves active tab', () => {
  const a = normalizeUrlForDedup('https://www.example.com/post/?utm_source=x&id=2&fbclid=123#sec');
  const b = normalizeUrlForDedup('https://example.com/post?id=2');
  assert.equal(a, b);

  const res = findDuplicateTabs(
    [
      { id: 1, url: 'https://www.example.com/post/?utm_source=a', title: 'Post', discarded: true },
      { id: 2, url: 'https://example.com/post', title: 'Post', discarded: false },
      { id: 3, url: 'https://other.com', title: 'Other', discarded: false },
    ],
    { activeId: 1 }
  );
  assert.equal(res.duplicates.length, 1);
  assert.equal(res.duplicates[0].keepId, 1);
  assert.deepEqual(res.closeIds, [2]);
});

test('recordUndoFeedback and recordMoveFeedback maintain opposite constraints cleanly', () => {
  const s1 = tabSignature({ title: 'Rust Docs', domain: 'doc.rust-lang.org' });
  const s2 = tabSignature({ title: 'Sourdough Recipe', domain: 'kingarthur.com' });
  const s3 = tabSignature({ title: 'Tokio Tutorial', domain: 'tokio.rs' });

  let store = recordUndoFeedback({}, [[s1, s2]]);
  let sets = feedbackPairSet(store);
  assert.ok(sets.cannotLink.has(sets.pairKey(s1, s2)));

  // Manual move of s1 with s3 and away from s2 flips constraint cleanly
  store = recordMoveFeedback(store, s1, [s3], [s2]);
  sets = feedbackPairSet(store);
  assert.ok(sets.mustLink.has(sets.pairKey(s1, s3)));
  assert.ok(sets.cannotLink.has(sets.pairKey(s1, s2)));

  // Move s1 with s2 overrides prior cannotLink
  store = recordMoveFeedback(store, s1, [s2], []);
  sets = feedbackPairSet(store);
  assert.ok(sets.mustLink.has(sets.pairKey(s1, s2)));
  assert.ok(!sets.cannotLink.has(sets.pairKey(s1, s2)));
});
