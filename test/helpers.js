import http from 'node:http';
import { createPulse } from '../src/server.js';

export function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const sse = (res, objs, { anthropic = false } = {}) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const o of objs) res.write(anthropic ? `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n` : `data: ${JSON.stringify(o)}\n\n`);
  if (!anthropic) res.write('data: [DONE]\n\n');
  res.end();
};

const chunk = (delta, finish_reason = null) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason }] });

/**
 * A fake OpenAI-compatible server (stands in for Ollama / LM Studio / OpenAI).
 * behaviour: 'ok' | 'tools' | 'hang' | 'error'
 */
export async function mockOpenAI(behaviour = 'ok', reply = 'hello from local') {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url: req.url, body, headers: req.headers });
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-local' }] }));
    }
    if (behaviour.current === 'hang' || behaviour === 'hang') return; // never answers
    if (behaviour === 'error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'model crashed' } }));
    }
    if (behaviour === 'tools') {
      return sse(res, [
        chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"Colombo"}' } }] }),
        chunk({}, 'tool_calls'),
        { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
      ]);
    }
    const words = reply.split(' ');
    sse(res, [
      chunk({ role: 'assistant', content: '' }),
      ...words.map((w, i) => chunk({ content: (i ? ' ' : '') + w })),
      chunk({}, 'stop'),
      { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [], usage: { prompt_tokens: 5, completion_tokens: words.length, total_tokens: 5 + words.length } },
    ]);
  });
  const port = await listen(server);
  return { server, port, seen, base: `http://127.0.0.1:${port}` };
}

/** A fake Anthropic Messages API. behaviour: 'text' | 'tools' */
export async function mockAnthropic(behaviour = 'text') {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({ url: req.url, body: JSON.parse(raw || '{}'), headers: req.headers });
    const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } };
    if (behaviour === 'tools') {
      return sse(res, [
        start,
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city": "Kan' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'dy"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } },
        { type: 'message_stop' },
      ], { anthropic: true });
    }
    sse(res, [
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello from ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cloud' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ], { anthropic: true });
  });
  const port = await listen(server);
  return { server, port, seen, base: `http://127.0.0.1:${port}` };
}

export const localBackend = (base, models = ['mock-local']) => ({
  provider: 'ollama', label: 'Ollama', base, openaiBase: base + '/v1', models: models.map((id) => ({ id })), online: true,
});

export const anthropicCloud = (base) => ({ kind: 'cloud', provider: 'anthropic', label: 'Anthropic', api: 'anthropic', baseUrl: base, apiKey: 'sk-ant-test', model: 'claude-opus-5-5' });

export async function startPulse({ locals = [], clouds = [], rules = {}, apiKey = null } = {}) {
  const { app, server } = createPulse({ rules, locals, clouds, persist: false, probes: [], apiKey });
  const port = await listen(server);
  app.port = port;
  return { app, server, port, url: (p) => `http://127.0.0.1:${port}${p}` };
}

export async function readSSE(res) {
  const text = await res.text();
  return text
    .split(/\n\n/)
    .map((b) => b.split('\n').find((l) => l.startsWith('data: '))?.slice(6))
    .filter((d) => d && d !== '[DONE]')
    .map((d) => JSON.parse(d));
}

export const post = (url, body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Raw request with a chosen Host header (fetch does not let you override Host). */
export function rawRequest(port, { method = 'GET', path = '/', host, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
