import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanDomain, cleanTitle, extractDomainBase, extractUrlHint, compressTabs, selectEligibleTabs } from '../src/core/sanitize.js';

test('cleanDomain strips common prefixes and non-http protocols', () => {
  assert.equal(cleanDomain('https://www.github.com/foo/bar?x=1#y'), 'github.com');
  assert.equal(cleanDomain('https://m.youtube.com/watch?v=123'), 'youtube.com');
  assert.equal(cleanDomain('file:///Users/test/report.pdf'), 'file');
  assert.equal(cleanDomain('not-a-url'), 'local');
});

test('extractDomainBase handles multi-part domains and ccTLDs', () => {
  assert.equal(extractDomainBase('en.wikipedia.org'), 'wikipedia');
  assert.equal(extractDomainBase('amazon.co.uk'), 'amazon');
  assert.equal(extractDomainBase('news.com.au'), 'news');
  assert.equal(extractDomainBase('x.com'), 'x');
  assert.equal(extractDomainBase('file'), 'file');
});

test('cleanTitle keeps legitimate short suffixes and strips site affixes', () => {
  assert.equal(cleanTitle('Annual Report - Draft', 'file'), 'Annual Report - Draft');
  assert.equal(cleanTitle('How to use - in bash', 'docs.example.com'), 'How to use - in bash');
  assert.equal(cleanTitle('Transformer (deep learning) - Wikipedia', 'en.wikipedia.org'), 'Transformer (deep learning)');
  assert.equal(cleanTitle('USB-C hub 7-in-1 - Amazon.co.uk', 'amazon.co.uk'), 'USB-C hub 7-in-1');
  assert.equal(cleanTitle('Post - Example', 'x.com'), 'Post - Example');
});

test('extractUrlHint pulls readable slugs and search queries while dropping IDs and secrets', () => {
  assert.equal(
    extractUrlHint('https://github.com/rust-lang/tokio/issues/42?token=secret123'),
    'rust lang tokio issues'
  );
  assert.equal(
    extractUrlHint('https://www.reddit.com/r/MechanicalKeyboards/comments/1abc9d/my_first_build/'),
    'MechanicalKeyboards 1abc9d my first build'
  );
  assert.equal(
    extractUrlHint('https://www.google.com/search?q=sourdough+starter&oq=secret&client=firefox'),
    'sourdough starter'
  );
  assert.equal(
    extractUrlHint('https://mail.google.com/mail/u/0/#inbox'),
    ''
  );
  const compressed = compressTabs([{ id: 1, url: 'https://docs.rs/serde_json/latest/serde_json/', title: 'Overview' }]);
  assert.equal(compressed[0].urlHint, 'serde json');
});

test('selectEligibleTabs includes container & private tabs by default and respects opt-out', () => {
  const tabs = [
    { id: 1, url: 'https://a.com', pinned: false, hidden: false, groupId: -1, cookieStoreId: 'firefox-default' },
    { id: 2, url: 'https://b.com', pinned: false, hidden: false, groupId: -1, cookieStoreId: 'firefox-container-1' },
    { id: 3, url: 'https://c.com', pinned: false, hidden: false, groupId: -1, cookieStoreId: 'firefox-private' },
    { id: 4, url: 'https://d.com', pinned: true, hidden: false, groupId: -1, cookieStoreId: 'firefox-default' },
    { id: 5, url: 'https://e.com', pinned: false, hidden: true, groupId: -1, cookieStoreId: 'firefox-default' },
    { id: 6, url: 'https://f.com', pinned: false, hidden: false, groupId: 42, cookieStoreId: 'firefox-default' },
    { id: 7, url: 'about:settings', pinned: false, hidden: false, groupId: -1, cookieStoreId: 'firefox-default' },
  ];

  assert.deepEqual(
    selectEligibleTabs(tabs).map((t) => t.id),
    [1, 2, 3]
  );
  assert.deepEqual(
    selectEligibleTabs(tabs, { includeContainers: false }).map((t) => t.id),
    [1]
  );
  assert.deepEqual(
    selectEligibleTabs(tabs, { includeGrouped: true }).map((t) => t.id),
    [1, 2, 3, 6]
  );
});
