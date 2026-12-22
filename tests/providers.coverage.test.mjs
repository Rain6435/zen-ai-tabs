import test from 'node:test';
import assert from 'node:assert/strict';
import {
  callGemini,
  callClaude,
  callOpenAI,
  callOpenAICompatible,
  callProvider,
  validateGroups,
  normalizeChatEndpoint,
  ProviderError,
} from '../src/adapters/aiProvider.js';

const TABS = [{ id: 1, domain: 'a.com', title: 'A' }];
const PLAN = { groups: [] };
const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

// Each entry is a response: an object (JSON 200), { status, text }, or an Error to throw.
function queue(...responses) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = responses.length > 1 ? responses.shift() : responses[0];
    if (r instanceof Error) throw r;
    const status = r.status ?? 200;
    const text = r.text ?? JSON.stringify(r);
    return { ok: status < 400, status, text: async () => text };
  };
  return calls;
}

const gemini = (parts, finishReason) => ({ candidates: [{ content: parts && { parts }, finishReason }] });
const openai = (content, extra = {}) => ({ choices: [{ message: { content }, ...extra }] });

test('transport errors are normalised', async () => {
  const abort = Object.assign(new Error('x'), { name: 'AbortError' });
  queue(abort);
  await assert.rejects(callGemini(TABS, 'k'), /Provider timeout/);
  queue(new TypeError('fetch failed'));
  await assert.rejects(callGemini(TABS, 'k'), /Network\/CORS error calling generativelanguage/);
  queue({ status: 500, text: 'boom' });
  await assert.rejects(callGemini(TABS, 'k'), (e) => e.status === 500);
  queue({ text: 'not json' });
  await assert.rejects(callGemini(TABS, 'k'), /non-JSON/);
});

test('a slow request is aborted by the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.fetch = (_url, { signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  const pending = assert.rejects(callGemini(TABS, 'k'), /Provider timeout/);
  t.mock.timers.tick(20000);
  await pending;
});

test('gemini parses fenced and wrapped JSON and reports truncation', async () => {
  queue(gemini([{ thought: true, text: 'hm' }, { text: '```json\n{"groups":[]}\n```' }, {}]));
  assert.deepEqual(await callGemini(TABS, 'k'), PLAN);
  queue(gemini([{ text: 'Sure: {"groups":[]} done' }]));
  assert.deepEqual(await callGemini(TABS, 'k', undefined, [{ name: 'Dev' }], { workspaces: [{ name: 'W' }], customPrompt: 'x' }), PLAN);
  queue(gemini(null, 'MAX_TOKENS'));
  await assert.rejects(callGemini(TABS, 'k'), /truncated/);
  queue({});
  await assert.rejects(callGemini(TABS, 'k'), /no content/);
  queue(gemini([{ text: '{"groups":' }], 'MAX_TOKENS'));
  await assert.rejects(callGemini(TABS, 'k'), /truncated/);
  queue(gemini([{ text: 'nope {bad} here' }]));
  await assert.rejects(callGemini(TABS, 'k'), /not valid JSON/);
  queue(gemini([{ text: 'no braces' }]));
  await assert.rejects(callGemini(TABS, 'k'), /not valid JSON/);
});

test('claude auth modes, temperature and error mapping', async () => {
  const ok = { content: [{ type: 'tool_use', name: 'apply_tab_groups', input: PLAN }] };
  const oauth = { type: 'oauth', token: 't' };
  let calls = queue(ok);
  await callClaude(TABS, 'k');
  assert.equal('temperature' in calls[0].body, false);
  assert.equal(calls[0].headers['x-api-key'], 'k');
  calls = queue(ok);
  await callClaude(TABS, oauth, 'claude-3-haiku');
  assert.equal(calls[0].headers.authorization, 'Bearer t');
  assert.equal(calls[0].body.temperature, 0);
  await assert.rejects(callClaude(TABS, oauth, 'claude-opus-4'), /limited to Haiku/);
  queue({ status: 401, text: 'no' });
  await assert.rejects(callClaude(TABS, oauth), /OAuth rejected \(HTTP 401/);
  queue({ status: 429, text: 'slow' });
  await assert.rejects(callClaude(TABS, oauth), /rate-limited/);
  queue({ status: 500, text: 'x' });
  await assert.rejects(callClaude(TABS, oauth), /HTTP 500/);
  queue({ stop_reason: 'max_tokens' });
  await assert.rejects(callClaude(TABS, 'k'), /truncated/);
  queue({ content: [{ type: 'tool_use', name: 'apply_tab_groups', input: 'str' }] });
  await assert.rejects(callClaude(TABS, 'k'), /no tool_use/);
});

test('openai refusal, truncation and reasoning flag', async () => {
  let calls = queue(openai('{"groups":[]}'));
  await callOpenAI(TABS, 'k');
  assert.equal(calls[0].body.reasoning_effort, 'none');
  calls = queue(openai('{"groups":[]}'));
  await callOpenAI(TABS, 'k', 'other');
  assert.equal('reasoning_effort' in calls[0].body, false);
  queue({ choices: [{ message: { refusal: 'no' } }] });
  await assert.rejects(callOpenAI(TABS, 'k'), /refused/);
  queue(openai('', { finish_reason: 'length' }));
  await assert.rejects(callOpenAI(TABS, 'k'), /truncated/);
  queue({});
  await assert.rejects(callOpenAI(TABS, 'k'), /no content/);
  queue(openai('{', { finish_reason: 'length' }));
  await assert.rejects(callOpenAI(TABS, 'k'), /truncated/);
  queue(openai('{'));
  await assert.rejects(callOpenAI(TABS, 'k'), /not valid JSON/);
});

test('custom endpoint retries without response_format', async () => {
  for (const status of [400, 422]) {
    const calls = queue({ status, text: 'x' }, openai({ groups: [] }));
    assert.deepEqual(await callOpenAICompatible(TABS, ''), PLAN);
    assert.equal('response_format' in calls[1].body, false);
  }
  queue({ status: 500, text: 'x' });
  await assert.rejects(callOpenAICompatible(TABS, 'k', 'm', [], { endpoint: 'http://h/v1' }), /HTTP 500/);
  queue({});
  await assert.rejects(callOpenAICompatible(TABS, 'k'), /no content/);
  assert.equal(normalizeChatEndpoint('http://h'), 'http://h/v1/chat/completions');
  assert.equal(normalizeChatEndpoint('http://h/custom'), 'http://h/custom');
  assert.equal(normalizeChatEndpoint(), 'http://localhost:11434/v1/chat/completions');
  assert.throws(() => normalizeChatEndpoint('nope'), /Invalid/);
  assert.throws(() => normalizeChatEndpoint('ftp://h'), /must start/);
});

test('callProvider dispatch and validateGroups edge cases', async () => {
  queue(gemini([{ text: '{"groups":[]}' }]));
  assert.deepEqual(await callProvider('gemini', TABS, 'k', '', []), PLAN);
  assert.throws(() => callProvider('nope', TABS), ProviderError);
  const allowed = new Set([1, 2, 3]);
  assert.deepEqual(validateGroups(null, allowed), { groups: [], dropped: 0 });
  const res = validateGroups(
    { groups: [null, { name: ' A ', color: 'bad', tabIds: [1, 1, 2, 9], workspace: 'WORK' }, { name: 'e', tabIds: [3], workspace: 'none' }] },
    allowed,
    ['E', null],
    { allowedWorkspaces: ['Work', { name: 'x' }, null] }
  );
  assert.deepEqual(res.groups, [
    { name: 'A', color: 'blue', tabIds: [1, 2], workspace: 'Work' },
    { name: 'e', color: 'blue', tabIds: [3] },
  ]);
  assert.equal(res.dropped, 2);
  assert.deepEqual(validateGroups({ groups: [] }, allowed, [], { allowedWorkspaces: null }).groups, []);
});
