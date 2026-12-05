import { classify } from './classifier.js';
import { costUsd } from './pricing.js';
import { decide } from './router.js';
import { rid } from './util.js';

/*
 * `pulse --demo` feeds the dashboard with simulated traffic so you can see the visualizer
 * without any model running. Every simulated event is flagged `demo: true` and the
 * dashboard shows a "Demo traffic" badge. No model is called.
 */

const PROMPTS = [
  'Translate "good morning, see you at the office" to French',
  'Summarize this paragraph in one sentence: the meeting moved to Thursday because the venue was unavailable.',
  'What is the capital of Australia?',
  'Fix the grammar: their going to the store tomorow',
  'Write a subject line for a product launch email',
  'Refactor this module to remove the race condition and add unit tests:\n```ts\nexport async function save(user) { cache[user.id] = user; await db.write(user); }\n```',
  'Design an event-driven architecture for order processing with exactly-once semantics. Compare Kafka and SQS trade-offs step by step.',
  'Debug this: TypeError: Cannot read properties of undefined (reading "map") at render (App.tsx:42:17)',
  'Classify this support ticket as billing, bug or feature request: "I was charged twice"',
  'Draft a reply to my landlord. My card is 4111 1111 1111 1111 and email is me@example.com',
  'Give me 5 emoji for a coffee shop post',
  'Prove that the sum of two even numbers is even, then derive the general case for multiples of k.',
  'Convert 72°F to Celsius',
  'Analyze the time complexity of this algorithm and optimize it:\n```py\nfor i in range(n):\n  for j in range(n):\n    if a[i]+a[j]==t: return i,j\n```',
];

export const FAKE_LOCALS = [{ provider: 'ollama', label: 'Ollama', openaiBase: 'demo', models: [{ id: 'llama3.2:3b' }] }];
export const FAKE_CLOUDS = [{ kind: 'cloud', provider: 'anthropic', label: 'Anthropic', api: 'anthropic', model: 'claude-opus-5-5' }];

export function startDemo(app, { intervalMs = 1400 } = {}) {
  app.demo = true;
  let n = 0;
  const tick = () => {
    const prompt = PROMPTS[Math.floor(Math.random() * PROMPTS.length)];
    const withTools = Math.random() < 0.12;
    const body = { messages: [{ role: 'user', content: prompt }], ...(withTools ? { tools: [{ type: 'function', function: { name: 'read_file' } }] } : {}) };
    const cls = classify(body);
    const d = decide(cls, { rules: app.rules, locals: FAKE_LOCALS, clouds: FAKE_CLOUDS, requestedModel: 'pulse-auto' });
    n++;
    if (d.error) {
      app.stats.record({ id: rid('demo_'), ts: Date.now(), demo: true, status: 'error', error: d.error.message, reason: d.reason, complexity: cls.complexity, privacy: cls.privacy, signals: cls.signals });
      return;
    }
    const failover = d.route === 'local' && !d.pinned && n % 11 === 0 && d.chain.length > 1;
    const target = failover ? d.chain[1] : d.chain[0];
    const tokensIn = cls.tokens + 40;
    const tokensOut = Math.round(60 + Math.random() * (target.kind === 'local' ? 220 : 700));
    const ttft = target.kind === 'local' ? 90 + Math.random() * 160 : 420 + Math.random() * 600;
    const latencyMs = Math.round(ttft + tokensOut * (target.kind === 'local' ? 9 : 14) + (failover ? 2500 : 0));
    const evt = {
      id: rid('demo_'), ts: Date.now(), demo: true, ingress: 'openai', requestedModel: 'pulse-auto', stream: true,
      route: target.kind, provider: target.provider, providerLabel: target.label, model: target.model,
      reason: failover ? 'failover after: Ollama gave no first token in time' : d.reason, pinned: d.pinned,
      complexity: cls.complexity, privacy: cls.privacy, signals: cls.signals, classifyMs: cls.ms,
      failover, attempts: failover ? [{ target: 'Ollama · llama3.2:3b', kind: 'local', error: 'timeout (simulated)' }] : [],
      status: 'ok', tokensIn, tokensOut, latencyMs, ttftMs: Math.round(ttft + (failover ? 2500 : 0)),
    };
    if (target.kind === 'local') {
      evt.savedUsd = costUsd(d.baselineModel, tokensIn, tokensOut);
      evt.baselineModel = d.baselineModel;
    } else evt.costUsd = costUsd(target.model, tokensIn, tokensOut);
    app.stats.record(evt);
  };
  const loop = () => {
    tick();
    timer = setTimeout(loop, intervalMs * (0.4 + Math.random()));
  };
  let timer = setTimeout(loop, 400);
  return () => clearTimeout(timer);
}
