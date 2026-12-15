import test from 'node:test';
import assert from 'node:assert/strict';
import {
  callGemini,
  callClaude,
  callOpenAI,
  callOpenAICompatible,
  normalizeChatEndpoint,
  validateGroups,
  ProviderError,
} from '../src/adapters/aiProvider.js';

const sampleTabs = [
  { id: 1, domain: 'github.com', title: 'Repo A' },
  { id: 2, domain: 'github.com', title: 'Repo B' },
];

function withMockFetch(fn, testBody) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fn;
  return Promise.resolve()
    .then(testBody)
    .finally(() => {
      globalThis.fetch = prevFetch;
    });
}

test('callGemini uses responseJsonSchema, 4096 maxOutputTokens, strips thoughts, and surfaces MAX_TOKENS', async () => {
  let capturedBody = null;
  await withMockFetch(
    async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { thought: true, text: 'internal reasoning' },
                  { text: '{"groups":[{"name":"💻 Dev","color":"blue","tabIds":[1,2]}]}' },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    },
    async () => {
      const res = await callGemini(sampleTabs, 'key-123');
      assert.equal(res.groups.length, 1);
      assert.equal(capturedBody.generationConfig.maxOutputTokens, 4096);
      assert.ok(capturedBody.generationConfig.responseJsonSchema);
      assert.equal(capturedBody.generationConfig.responseSchema, undefined);
    }
  );

  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"groups":[' }] } }],
        }),
        { status: 200 }
      ),
    async () => {
      await assert.rejects(() => callGemini(sampleTabs, 'key-123'), /MAX_TOKENS/);
    }
  );
});

test('callClaude omits temperature on claude-haiku-5-5, keeps it on 4.5, and preserves OAuth 429 text', async () => {
  const bodies = [];
  await withMockFetch(
    async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          content: [{ type: 'tool_use', name: 'apply_tab_groups', input: { groups: [] } }],
        }),
        { status: 200 }
      );
    },
    async () => {
      await callClaude(sampleTabs, 'sk-ant-api-1', 'claude-haiku-5-5');
      await callClaude(sampleTabs, { type: 'oauth', token: 'sk-ant-oat01-1' }, 'claude-haiku-4-5-20251001');
      assert.equal('temperature' in bodies[0], false);
      assert.equal(bodies[0].max_tokens, 4096);
      assert.equal(bodies[1].temperature, 0);
    }
  );

  await withMockFetch(
    async () => new Response('{"error":{"type":"rate_limit_error","message":"OAuth gate"}}', { status: 429 }),
    async () => {
      await assert.rejects(
        () => callClaude(sampleTabs, { type: 'oauth', token: 'sk-ant-oat01-1' }, 'claude-haiku-5-5'),
        (err) => err instanceof ProviderError && err.status === 429 && err.message.includes('OAuth gate')
      );
    }
  );
});

test('callOpenAI gates reasoning_effort to gpt-6-luna and surfaces refusals', async () => {
  const bodies = [];
  await withMockFetch(
    async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"groups":[]}' } }] }),
        { status: 200 }
      );
    },
    async () => {
      await callOpenAI(sampleTabs, 'sk-1', 'gpt-6-luna');
      await callOpenAI(sampleTabs, 'sk-1', 'gpt-4o');
      await callOpenAI(sampleTabs, 'sk-1', 'gpt-6-astra');
      assert.equal(bodies[0].reasoning_effort, 'none');
      assert.equal('reasoning_effort' in bodies[1], false);
      assert.equal('reasoning_effort' in bodies[2], false);
    }
  );

  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { refusal: 'Policy refusal' } }] }),
        { status: 200 }
      ),
    async () => {
      await assert.rejects(() => callOpenAI(sampleTabs, 'sk-1', 'gpt-6-luna'), /Policy refusal/);
    }
  );
});

test('callOpenAICompatible normalizes endpoint, omits empty auth, falls back on 400 response_format, and strips fences', async () => {
  assert.equal(normalizeChatEndpoint('http://localhost:11434'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(normalizeChatEndpoint('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1/chat/completions');

  let calls = 0;
  let lastInit = null;
  await withMockFetch(
    async (url, init) => {
      calls++;
      lastInit = init;
      assert.equal(url, 'http://localhost:11434/v1/chat/completions');
      const body = JSON.parse(init.body);
      if (calls === 1 && body.response_format) {
        return new Response('unsupported response_format', { status: 400 });
      }
      assert.match(body.messages[0].content, /Group by project/);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"groups":[{"name":"🔧 Dev","color":"cyan","tabIds":[1,2]}]}\n```' } }],
        }),
        { status: 200 }
      );
    },
    async () => {
      const res = await callOpenAICompatible(sampleTabs, '', 'llama3.2', [], {
        endpoint: 'http://localhost:11434',
        customPrompt: 'Group by project',
      });
      assert.equal(calls, 2);
      assert.equal('authorization' in lastInit.headers, false);
      assert.equal(res.groups[0].name, '🔧 Dev');
    }
  );
});

test('validateGroups allows 1-tab existing-group merge, avoids seen poisoning, and validates allowedWorkspaces', () => {
  const allowed = new Set([1, 2, 3]);
  const raw = {
    groups: [
      { name: 'New Tiny', color: 'blue', tabIds: [1] }, // dropped (<2)
      { name: '💻 Dev', color: 'green', tabIds: [1, 2], workspace: 'work' },
      { name: 'Existing Group', color: 'purple', tabIds: [3], workspace: 'nonexistent' },
      { name: 'Bad New', color: 'red', tabIds: [999, 3] }, // 999 invalid, 3 already used -> dropped
    ],
  };
  const res = validateGroups(raw, allowed, ['existing group'], { allowedWorkspaces: ['Work', 'Personal'] });
  assert.equal(res.groups.length, 2);
  assert.deepEqual(res.groups[0], { name: '💻 Dev', color: 'green', tabIds: [1, 2], workspace: 'Work' });
  assert.deepEqual(res.groups[1], { name: 'Existing Group', color: 'purple', tabIds: [3] });
  assert.equal(res.dropped, 2);
});
