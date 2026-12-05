import { anthropicEventsToOpenAI, openaiToAnthropic } from './anthropic.js';
import { parseSSE, UpstreamError } from './util.js';

export const HOP_HEADER = 'x-pulse-hop';
const ANTHROPIC_VERSION = process.env.PULSE_ANTHROPIC_VERSION || '2023-06-01';

async function failIfNotOk(res, target) {
  if (res.ok) return;
  let text = '';
  try {
    text = (await res.text()).slice(0, 2000);
  } catch {
    /* ignore */
  }
  let message = text;
  try {
    const j = JSON.parse(text);
    message = j.error?.message || j.message || text;
  } catch {
    /* not JSON */
  }
  throw new UpstreamError(res.status, `${target.label} ${res.status}: ${message || res.statusText}`, target.provider);
}

function isReasoningOpenAIModel(model) {
  return /^(gpt-5|o\d)/i.test(model);
}

/** Build the body sent to an OpenAI-compatible backend (Ollama, LM Studio, llama.cpp, OpenAI, Gemini). */
export function openaiUpstreamBody(body, target) {
  const out = { ...body, model: target.model, stream: true, stream_options: { include_usage: true } };
  if (target.provider === 'openai') {
    if (out.max_tokens != null && out.max_completion_tokens == null) out.max_completion_tokens = out.max_tokens;
    delete out.max_tokens;
    if (isReasoningOpenAIModel(target.model)) {
      delete out.temperature;
      delete out.top_p;
    }
  }
  return out;
}

async function* openaiChunks(res, target) {
  for await (const ev of parseSSE(res.body)) {
    if (ev.data === '[DONE]') return;
    let j;
    try {
      j = JSON.parse(ev.data);
    } catch {
      continue;
    }
    if (j.error) throw new UpstreamError(502, `${target.label}: ${j.error.message || JSON.stringify(j.error)}`, target.provider);
    yield j;
  }
}

async function* anthropicEvents(res) {
  for await (const ev of parseSSE(res.body)) {
    let j;
    try {
      j = JSON.parse(ev.data);
    } catch {
      continue;
    }
    yield j;
  }
}

/**
 * Open a streaming request to a target. Always streams upstream, even for non-streaming
 * clients, so time-to-first-token can be measured and failover can happen before any byte
 * reaches the client.
 *
 * @returns {Promise<{ kind: 'openai'|'anthropic', iter: AsyncIterator }>}
 *   kind 'openai'    -> iter yields Chat Completions chunks
 *   kind 'anthropic' -> iter yields raw Anthropic stream events (native pass-through)
 */
export async function startUpstream(target, { openaiBody, anthropicBody, clientHeaders = {} }, signal) {
  if (target.api === 'anthropic') {
    const native = !!anthropicBody;
    const body = native ? { ...anthropicBody, model: target.model, stream: true } : openaiToAnthropic(openaiBody, target.model);
    const headers = {
      'content-type': 'application/json',
      'x-api-key': target.apiKey,
      'anthropic-version': (native && clientHeaders['anthropic-version']) || ANTHROPIC_VERSION,
      [HOP_HEADER]: '1',
    };
    if (native && clientHeaders['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
    const res = await fetch(target.baseUrl.replace(/\/+$/, '') + '/v1/messages', { method: 'POST', headers, body: JSON.stringify(body), signal });
    await failIfNotOk(res, target);
    const events = anthropicEvents(res);
    return native ? { kind: 'anthropic', iter: events } : { kind: 'openai', iter: anthropicEventsToOpenAI(events, target.model) };
  }

  const headers = { 'content-type': 'application/json', [HOP_HEADER]: '1' };
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
  const res = await fetch(target.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify(openaiUpstreamBody(openaiBody, target)),
    signal,
  });
  await failIfNotOk(res, target);
  return { kind: 'openai', iter: openaiChunks(res, target) };
}
