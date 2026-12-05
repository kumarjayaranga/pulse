import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify } from '../src/classifier.js';
import { DEFAULT_RULES } from '../src/config.js';
import { decide } from '../src/router.js';

const ask = (content, extra = {}) => classify({ messages: [{ role: 'user', content }], ...extra });

test('light tasks score low', () => {
  for (const p of ['Translate "good night" to French', 'What is the capital of Japan?', 'Fix the grammar: me and him goes there', 'hello!']) {
    const c = ask(p);
    assert.ok(c.complexity < DEFAULT_RULES.threshold, `${p} -> ${c.complexity}`);
  }
});

test('coding and reasoning tasks score high', () => {
  const prompts = [
    'Design an event-driven architecture for payments and compare Kafka vs SQS trade-offs step by step',
    'Debug this:\nTraceback (most recent call last):\n  File "app.py", line 3\nKeyError: "id"\nand refactor the function to be safe',
    'Write a function that implements an LRU cache in O(1) and add unit tests\n```python\nclass LRU: pass\n```',
  ];
  for (const p of prompts) {
    const c = ask(p);
    assert.ok(c.complexity >= DEFAULT_RULES.threshold, `${p.slice(0, 40)} -> ${c.complexity}`);
  }
});

test('privacy detectors fire on sensitive data and stay quiet on plain text', () => {
  assert.deepEqual(ask('Summarize the plot of Hamlet').privacy, []);
  assert.ok(ask('reach me at jane.doe@corp.com').privacy.includes('email address'));
  assert.ok(ask('card 4111 1111 1111 1111').privacy.includes('payment card'));
  assert.deepEqual(ask('order 1234 5678 9012 3456').privacy, [], 'non-Luhn numbers are not cards');
  assert.ok(ask('AWS key AKIAABCDEFGHIJKLMNOP').privacy.includes('api key / secret'));
  assert.ok(ask('-----BEGIN RSA PRIVATE KEY-----').privacy.includes('private key'));
  assert.ok(ask('the patient diagnosis was').privacy.includes('health data'));
  assert.ok(ask('call +94 77 123 4567').privacy.includes('phone number'));
});

test('system prompt text is not scanned for privacy', () => {
  const c = classify({ messages: [{ role: 'system', content: 'Contact support@vendor.com' }, { role: 'user', content: 'hi' }] });
  assert.deepEqual(c.privacy, []);
});

test('images and tools are detected', () => {
  const c = classify({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }],
    tools: [{ type: 'function', function: { name: 'x' } }],
  });
  assert.equal(c.hasImages, true);
  assert.equal(c.hasTools, true);
});

test('classifier is fast', () => {
  const big = 'lorem ipsum dolor sit amet '.repeat(4000);
  const c = ask(big);
  assert.ok(c.ms < 50, `took ${c.ms} ms`);
});

const L = [{ provider: 'ollama', label: 'Ollama', openaiBase: 'x', models: [{ id: 'llama3.2' }, { id: 'qwen3' }] }];
const C = [
  { kind: 'cloud', provider: 'openai', label: 'OpenAI', api: 'openai', model: 'gpt-5' },
  { kind: 'cloud', provider: 'anthropic', label: 'Anthropic', api: 'anthropic', model: 'claude-opus-5-5' },
];
const R = { ...DEFAULT_RULES };

test('router: easy -> local with cloud failover chain', () => {
  const d = decide(ask('hi there'), { rules: R, locals: L, clouds: C });
  assert.equal(d.route, 'local');
  assert.deepEqual(d.chain.map((t) => t.model), ['llama3.2', 'gpt-5', 'claude-opus-5-5']);
});

test('router: preferred local model and cloud provider are honoured', () => {
  const d = decide(ask('Refactor and debug this distributed system design'), { rules: { ...R, localModel: 'qwen3', cloudProvider: 'anthropic' }, locals: L, clouds: C });
  assert.equal(d.route, 'cloud');
  assert.deepEqual(d.chain.map((t) => t.model), ['claude-opus-5-5', 'gpt-5', 'qwen3']);
});

test('router: modes, vision, tools, size', () => {
  assert.equal(decide(ask('Refactor this distributed design step by step'), { rules: { ...R, mode: 'local' }, locals: L, clouds: C }).route, 'local');
  assert.equal(decide(ask('hi'), { rules: { ...R, mode: 'cloud' }, locals: L, clouds: C }).route, 'cloud');
  const tools = ask('hi', { tools: [{ type: 'function', function: { name: 'x' } }] });
  assert.equal(decide(tools, { rules: R, locals: L, clouds: C }).reason, 'tool calling');
  assert.equal(decide(tools, { rules: { ...R, toolsToCloud: false }, locals: L, clouds: C }).route, 'local');
  assert.match(decide(ask('word '.repeat(50000)), { rules: R, locals: L, clouds: C }).reason, /large context/);
});

test('router: explicit model names', () => {
  const hard = ask('Refactor this distributed design step by step');
  assert.equal(decide(hard, { rules: R, locals: L, clouds: C, requestedModel: 'llama3.2' }).route, 'local');
  assert.equal(decide(ask('hi'), { rules: R, locals: L, clouds: C, requestedModel: 'claude-sonnet-5-5' }).chain[0].model, 'claude-sonnet-5-5');
  assert.equal(decide(ask('hi'), { rules: R, locals: L, clouds: C, requestedModel: 'openai/gpt-5-mini' }).chain[0].model, 'gpt-5-mini');
  // Claude Code always names a claude-* model; via /v1/messages that stays auto-routed.
  assert.equal(decide(ask('hi'), { rules: R, locals: L, clouds: C, ingress: 'anthropic', requestedModel: 'claude-sonnet-5-5' }).route, 'local');
});

test('router: nothing available is a clear error', () => {
  const d = decide(ask('hi'), { rules: R, locals: [], clouds: [] });
  assert.equal(d.error.type, 'no_backends');
});
