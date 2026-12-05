import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { anthropicCloud, localBackend, mockAnthropic, mockOpenAI, post, rawRequest, readSSE, startPulse } from './helpers.js';

const closers = [];
after(async () => {
  for (const c of closers) await c();
});
const track = (srv) => {
  closers.push(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  return srv;
};

const SIMPLE = { model: 'pulse-auto', messages: [{ role: 'user', content: 'Translate "thank you" to Spanish' }] };
const HARD = {
  model: 'pulse-auto',
  messages: [{ role: 'user', content: 'Refactor this to remove the race condition and explain the trade-offs step by step:\n```js\nasync function save(u){ cache[u.id]=u; await db.write(u) }\n```' }],
};

async function setup({ local = 'ok', cloud = 'text', rules = {} } = {}) {
  const l = local ? await mockOpenAI(local) : null;
  const a = cloud ? await mockAnthropic(cloud) : null;
  if (l) track(l.server);
  if (a) track(a.server);
  const p = await startPulse({ locals: l ? [localBackend(l.base)] : [], clouds: a ? [anthropicCloud(a.base)] : [], rules });
  closers.push(() => p.app.close());
  return { l, a, p };
}

describe('OpenAI ingress', () => {
  test('simple prompt streams from the local model', async () => {
    const { p, a } = await setup();
    const res = await post(p.url('/v1/chat/completions'), { ...SIMPLE, stream: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-pulse-route'), 'local');
    const chunks = await readSSE(res);
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
    assert.equal(text, 'hello from local');
    assert.equal(a.seen.length, 0);
    const evt = p.app.stats.recent[0];
    assert.equal(evt.route, 'local');
    assert.ok(evt.savedUsd > 0, 'local request records an estimated saving');
  });

  test('complex coding prompt escalates to cloud and is translated to OpenAI chunks', async () => {
    const { p, a, l } = await setup();
    const res = await post(p.url('/v1/chat/completions'), { ...HARD, stream: true, temperature: 0.3 });
    assert.equal(res.headers.get('x-pulse-route'), 'cloud');
    const chunks = await readSSE(res);
    assert.equal(chunks.map((c) => c.choices?.[0]?.delta?.content || '').join(''), 'hello from cloud');
    assert.equal(chunks.at(-1).usage.completion_tokens, 4);
    assert.equal(l.seen.filter((s) => s.url.includes('chat')).length, 0);
    const sent = a.seen[0].body;
    assert.equal(sent.model, 'claude-opus-5-5');
    assert.equal(sent.temperature, undefined, 'sampling params are not forwarded to Claude');
    assert.ok(sent.max_tokens > 0);
  });

  test('non-streaming request is aggregated into a chat.completion', async () => {
    const { p } = await setup();
    const res = await post(p.url('/v1/chat/completions'), SIMPLE);
    const body = await res.json();
    assert.equal(body.object, 'chat.completion');
    assert.equal(body.choices[0].message.content, 'hello from local');
    assert.equal(body.choices[0].finish_reason, 'stop');
  });

  test('tool calls from Anthropic come back as OpenAI tool_calls', async () => {
    const { p, a } = await setup({ cloud: 'tools' });
    const req = {
      model: 'pulse-auto',
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Weather in Kandy?' },
      ],
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      tool_choice: 'required',
    };
    const body = await (await post(p.url('/v1/chat/completions'), req)).json();
    const msg = body.choices[0].message;
    assert.equal(body.choices[0].finish_reason, 'tool_calls');
    assert.equal(msg.content, 'Checking.');
    assert.equal(msg.tool_calls[0].id, 'toolu_1');
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { city: 'Kandy' });
    const sent = a.seen[0].body;
    assert.equal(sent.system, 'You are helpful.');
    assert.equal(sent.tools[0].input_schema.properties.city.type, 'string');
    assert.deepEqual(sent.tool_choice, { type: 'auto' });
  });

  test('tool results are sent to Anthropic as tool_result blocks in one user turn', async () => {
    const { p, a } = await setup();
    await post(p.url('/v1/chat/completions'), {
      model: 'pulse-cloud',
      messages: [
        { role: 'user', content: 'Weather in Kandy and Galle?' },
        { role: 'assistant', content: null, tool_calls: [
          { id: 't1', type: 'function', function: { name: 'w', arguments: '{"city":"Kandy"}' } },
          { id: 't2', type: 'function', function: { name: 'w', arguments: '{"city":"Galle"}' } },
        ] },
        { role: 'tool', tool_call_id: 't1', content: '24C' },
        { role: 'tool', tool_call_id: 't2', content: '29C' },
      ],
    });
    const msgs = a.seen[0].body.messages;
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs[1].content.map((b) => b.type), ['tool_use', 'tool_use']);
    assert.deepEqual(msgs[1].content[0].input, { city: 'Kandy' });
    assert.deepEqual(msgs[2].content.map((b) => [b.type, b.tool_use_id, b.content]), [['tool_result', 't1', '24C'], ['tool_result', 't2', '29C']]);
  });

  test('local tool-call stream is passed through intact', async () => {
    const { p } = await setup({ local: 'tools', rules: { toolsToCloud: false } });
    const res = await post(p.url('/v1/chat/completions'), {
      ...SIMPLE,
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
    });
    const body = await res.json();
    assert.equal(res.headers.get('x-pulse-route'), 'local');
    assert.equal(body.choices[0].message.tool_calls[0].function.arguments, '{"city":"Colombo"}');
  });
});

describe('failover and privacy', () => {
  test('offline local model fails over to cloud', async () => {
    const a = await mockAnthropic();
    track(a.server);
    const p = await startPulse({ locals: [localBackend('http://127.0.0.1:9')], clouds: [anthropicCloud(a.base)] });
    closers.push(() => p.app.close());
    const res = await post(p.url('/v1/chat/completions'), SIMPLE);
    assert.equal(res.headers.get('x-pulse-route'), 'cloud');
    assert.match(res.headers.get('x-pulse-reason'), /failover/);
    assert.equal((await res.json()).choices[0].message.content, 'hello from cloud');
    assert.equal(p.app.stats.recent[0].failover, true);
  });

  test('local model that never sends a first token fails over after the timeout', async () => {
    const { p } = await setup({ local: 'hang', rules: { localTimeoutMs: 1000 } });
    const t0 = Date.now();
    const res = await post(p.url('/v1/chat/completions'), SIMPLE);
    assert.equal(res.headers.get('x-pulse-route'), 'cloud');
    assert.ok(Date.now() - t0 >= 900);
    assert.equal((await res.json()).choices[0].message.content, 'hello from cloud');
  });

  test('local 500 error fails over to cloud', async () => {
    const { p } = await setup({ local: 'error' });
    const res = await post(p.url('/v1/chat/completions'), SIMPLE);
    assert.equal(res.headers.get('x-pulse-route'), 'cloud');
  });

  test('failover disabled returns the error instead', async () => {
    const { p, a } = await setup({ local: 'error', rules: { failover: false } });
    const res = await post(p.url('/v1/chat/completions'), SIMPLE);
    assert.equal(res.status, 502);
    assert.equal(a.seen.length, 0);
  });

  test('sensitive prompt stays local even when it is complex', async () => {
    const { p, a } = await setup();
    const res = await post(p.url('/v1/chat/completions'), {
      model: 'pulse-auto',
      messages: [{ role: 'user', content: HARD.messages[0].content + '\nOur key is sk-proj-abcdefghijklmnopqrstuvwxyz123456' }],
    });
    assert.equal(res.headers.get('x-pulse-route'), 'local');
    assert.match(res.headers.get('x-pulse-reason'), /privacy/);
    assert.equal(a.seen.length, 0);
  });

  test('sensitive prompt never fails over to cloud', async () => {
    const { p, a } = await setup({ local: 'error' });
    const res = await post(p.url('/v1/chat/completions'), { model: 'pulse-auto', messages: [{ role: 'user', content: 'Email jane@corp.com the summary' }] });
    assert.equal(res.status, 502);
    assert.equal(a.seen.length, 0, 'cloud must not see the private prompt');
  });

  test('sensitive prompt with no local model is refused, not sent to cloud', async () => {
    const { p, a } = await setup({ local: null });
    const res = await post(p.url('/v1/chat/completions'), { model: 'pulse-auto', messages: [{ role: 'user', content: 'My card is 4111 1111 1111 1111' }] });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'privacy_pinned');
    assert.equal(a.seen.length, 0);
  });
});

describe('Anthropic ingress (Claude Code)', () => {
  const claudeReq = (extra = {}) => ({
    model: 'claude-sonnet-5-5',
    max_tokens: 1024,
    system: [{ type: 'text', text: 'You are a coding agent.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Translate "hello" to German' }] }],
    ...extra,
  });

  test('simple prompt is answered by the local model in Anthropic SSE format', async () => {
    const { p, l } = await setup();
    const res = await post(p.url('/v1/messages'), claudeReq({ stream: true }), { 'anthropic-version': '2023-06-01' });
    assert.equal(res.headers.get('x-pulse-route'), 'local');
    const events = await readSSE(res);
    assert.deepEqual(events.map((e) => e.type), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    assert.equal(events.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join(''), 'hello from local');
    assert.equal(events.at(-2).delta.stop_reason, 'end_turn');
    const sent = l.seen.find((s) => s.url.includes('chat')).body;
    assert.equal(sent.messages[0].role, 'system');
    assert.equal(sent.model, 'mock-local');
  });

  test('cloud route is a native pass-through that keeps the requested Claude model and beta headers', async () => {
    const { p, a } = await setup({ cloud: 'tools' });
    const res = await post(p.url('/v1/messages'), claudeReq({ messages: HARD.messages, tools: [{ name: 'get_weather', input_schema: { type: 'object' } }] }), {
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'some-beta-2026-01-01',
    });
    const msg = await res.json();
    assert.equal(res.headers.get('x-pulse-route'), 'cloud');
    assert.equal(msg.type, 'message');
    assert.equal(msg.stop_reason, 'tool_use');
    assert.deepEqual(msg.content[1], { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Kandy' } });
    assert.equal(a.seen[0].body.model, 'claude-sonnet-5-5');
    assert.equal(a.seen[0].headers['anthropic-beta'], 'some-beta-2026-01-01');
  });

  test('local tool calls are translated to tool_use blocks', async () => {
    const { p } = await setup({ local: 'tools', rules: { toolsToCloud: false } });
    const res = await post(p.url('/v1/messages'), claudeReq({ tools: [{ name: 'get_weather', input_schema: { type: 'object' } }] }));
    const msg = await res.json();
    assert.equal(msg.stop_reason, 'tool_use');
    assert.deepEqual(msg.content[0], { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Colombo' } });
  });

  test('count_tokens returns an estimate', async () => {
    const { p } = await setup();
    const body = await (await post(p.url('/v1/messages/count_tokens'), claudeReq())).json();
    assert.ok(body.input_tokens > 0);
  });
});

describe('server', () => {
  test('/v1/models lists aliases, local and cloud models', async () => {
    const { p } = await setup();
    const ids = (await (await fetch(p.url('/v1/models'))).json()).data.map((m) => m.id);
    assert.deepEqual(ids, ['pulse-auto', 'pulse-local', 'pulse-cloud', 'mock-local', 'anthropic/claude-opus-5-5']);
  });

  test('explicit local model name pins the route', async () => {
    const { p } = await setup();
    const res = await post(p.url('/v1/chat/completions'), { ...HARD, model: 'mock-local' });
    assert.equal(res.headers.get('x-pulse-route'), 'local');
  });

  test('cross-origin requests from web pages are rejected', async () => {
    const { p, a } = await setup();
    const res = await post(p.url('/v1/chat/completions'), HARD, { origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.equal(a.seen.length, 0);
  });

  test('a tunnel Host reaches /v1 only with the Pulse API key', async () => {
    const p = await startPulse({ apiKey: 'secret-key', locals: [localBackend('http://127.0.0.1:9')] });
    closers.push(() => p.app.close());
    const host = 'abc.trycloudflare.com';
    assert.equal((await rawRequest(p.port, { path: '/v1/models', host, headers: { authorization: 'Bearer secret-key' } })).status, 200);
    assert.equal((await rawRequest(p.port, { path: '/v1/models', host, headers: { authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await rawRequest(p.port, { path: '/v1/models', host })).status, 401);
    // The dashboard and its rule API are never reachable through a remote Host, key or not.
    const rules = await rawRequest(p.port, { method: 'POST', path: '/pulse/api/rules', host, headers: { authorization: 'Bearer secret-key', 'content-type': 'application/json' }, body: '{"privacyGuard":false}' });
    assert.equal(rules.status, 403);
    assert.equal((await rawRequest(p.port, { path: '/', host })).status, 403);
    assert.equal(p.app.rules.privacyGuard, true);
  });

  test('a remote Host is refused when no Pulse API key is set', async () => {
    const { p } = await setup();
    assert.equal((await rawRequest(p.port, { path: '/v1/models', host: 'evil.example' })).status, 403);
  });

  test('dashboard rule updates require JSON and are sanitised', async () => {
    const { p } = await setup();
    const bad = await fetch(p.url('/pulse/api/rules'), { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"mode":"cloud"}' });
    assert.equal(bad.status, 415);
    const ok = await (await post(p.url('/pulse/api/rules'), { mode: 'local', threshold: 7, bogus: 1 })).json();
    assert.equal(ok.mode, 'local');
    assert.equal(ok.threshold, 1);
    assert.equal(ok.bogus, undefined);
  });

  test('route preview classifies without calling a model', async () => {
    const { p, a, l } = await setup();
    const r = await (await post(p.url('/pulse/api/classify'), { prompt: HARD.messages[0].content })).json();
    assert.equal(r.decision.route, 'cloud');
    assert.ok(r.classification.complexity >= 0.5);
    assert.equal(a.seen.length + l.seen.length, 0);
  });

  test('dashboard is served', async () => {
    const { p } = await setup();
    const res = await fetch(p.url('/'));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Pulse/);
  });
});
