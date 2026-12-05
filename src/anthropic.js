import { rid, textOf, UpstreamError } from './util.js';

/*
 * Translation between the OpenAI Chat Completions shape (Pulse's internal format) and the
 * Anthropic Messages shape, in both directions, for requests, responses and streams.
 */

const STOP_TO_OPENAI = { end_turn: 'stop', stop_sequence: 'stop', pause_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls', refusal: 'content_filter' };
const STOP_TO_ANTHROPIC = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' };

function parseDataUrl(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || '');
  return m ? { media_type: m[1], data: m[2] } : null;
}

function safeJson(s) {
  if (s && typeof s === 'object') return s;
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' ? v : { value: v };
  } catch {
    return { _raw: String(s) };
  }
}

// ---------------------------------------------------------------- OpenAI request -> Anthropic

function userPartsToBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  const blocks = [];
  for (const p of content || []) {
    if (!p) continue;
    if (p.type === 'text' || p.type === 'input_text') blocks.push({ type: 'text', text: p.text ?? '' });
    else if (p.type === 'image_url' || p.type === 'input_image') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const d = parseDataUrl(url);
      blocks.push(d ? { type: 'image', source: { type: 'base64', ...d } } : { type: 'image', source: { type: 'url', url } });
    }
  }
  return blocks;
}

export function openaiToAnthropic(body, model) {
  const system = [];
  const messages = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (const m of body.messages || []) {
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(m.content);
      if (t) system.push(t);
    } else if (m.role === 'user') {
      push('user', userPartsToBlocks(m.content));
    } else if (m.role === 'assistant') {
      const blocks = [];
      const t = textOf(m.content);
      if (t) blocks.push({ type: 'text', text: t });
      for (const tc of m.tool_calls || []) {
        blocks.push({ type: 'tool_use', id: tc.id || rid('toolu_'), name: tc.function?.name || 'tool', input: safeJson(tc.function?.arguments) });
      }
      push('assistant', blocks);
    } else if (m.role === 'tool' || m.role === 'function') {
      push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id || m.name || 'unknown', content: textOf(m.content) || '(empty)' }]);
    }
  }

  const out = {
    model,
    max_tokens: body.max_completion_tokens ?? body.max_tokens ?? 16000,
    messages,
    stream: true,
  };
  if (system.length) out.system = system.join('\n\n');
  const stop = typeof body.stop === 'string' ? [body.stop] : Array.isArray(body.stop) ? body.stop : null;
  if (stop?.length) out.stop_sequences = stop;
  if (body.user) out.metadata = { user_id: String(body.user).slice(0, 256) };

  const tools = (body.tools || []).filter((t) => t?.type === 'function' && t.function?.name);
  if (tools.length) {
    out.tools = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
    // Forced tool choice ("required" / a named function) is rejected by the newest Claude
    // models, so it is softened to "auto". "none" maps directly.
    if (body.tool_choice === 'none') out.tool_choice = { type: 'none' };
    else out.tool_choice = { type: 'auto' };
    if (body.parallel_tool_calls === false && out.tool_choice.type === 'auto') out.tool_choice.disable_parallel_tool_use = true;
  }
  // temperature / top_p are intentionally not forwarded: current Claude models reject
  // non-default sampling settings, and Pulse picked this model, not the client.
  return out;
}

// ---------------------------------------------------------------- Anthropic stream -> OpenAI chunks

export async function* anthropicEventsToOpenAI(events, model) {
  const id = rid('chatcmpl-pulse-');
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish_reason = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] });
  const blockToTool = new Map();
  let toolCount = 0;
  let inTok = 0;
  let outTok = 0;
  let finish = null;
  let ended = false;

  for await (const e of events) {
    switch (e.type) {
      case 'message_start': {
        const u = e.message?.usage || {};
        inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        outTok = u.output_tokens || 0;
        yield chunk({ role: 'assistant', content: '' });
        break;
      }
      case 'content_block_start':
        if (e.content_block?.type === 'tool_use') {
          const idx = toolCount++;
          blockToTool.set(e.index, idx);
          yield chunk({ tool_calls: [{ index: idx, id: e.content_block.id, type: 'function', function: { name: e.content_block.name, arguments: '' } }] });
        }
        break;
      case 'content_block_delta':
        if (e.delta?.type === 'text_delta') yield chunk({ content: e.delta.text });
        else if (e.delta?.type === 'input_json_delta' && blockToTool.has(e.index)) {
          yield chunk({ tool_calls: [{ index: blockToTool.get(e.index), function: { arguments: e.delta.partial_json } }] });
        }
        break;
      case 'message_delta':
        if (e.delta?.stop_reason) finish = STOP_TO_OPENAI[e.delta.stop_reason] || 'stop';
        if (e.usage?.output_tokens != null) outTok = e.usage.output_tokens;
        break;
      case 'message_stop':
        ended = true;
        yield chunk({}, finish || 'stop');
        yield { id, object: 'chat.completion.chunk', created, model, choices: [], usage: { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok } };
        break;
      case 'error':
        throw new UpstreamError(502, e.error?.message || 'Anthropic stream error', 'anthropic');
      default:
        break;
    }
  }
  if (!ended) throw new UpstreamError(502, 'Anthropic stream ended early', 'anthropic');
}

// ---------------------------------------------------------------- Anthropic request -> OpenAI

export function anthropicToOpenAI(body) {
  const messages = [];
  const sys = typeof body.system === 'string' ? body.system : textOf(body.system);
  if (sys) messages.push({ role: 'system', content: sys });

  for (const m of body.messages || []) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
    if (m.role === 'user') {
      const parts = [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const c = typeof b.content === 'string' ? b.content : textOf(b.content);
          messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: (b.is_error ? '[error] ' : '') + (c || '') });
        } else if (b.type === 'text') parts.push({ type: 'text', text: b.text });
        else if (b.type === 'image') {
          const url = b.source?.type === 'base64' ? `data:${b.source.media_type};base64,${b.source.data}` : b.source?.url;
          if (url) parts.push({ type: 'image_url', image_url: { url } });
        } else if (b.type === 'document') {
          const t = b.source?.type === 'text' ? b.source.data : b.title || '';
          parts.push({ type: 'text', text: t ? `[document] ${t}` : '[document omitted]' });
        }
      }
      if (parts.length) {
        const onlyText = parts.every((p) => p.type === 'text');
        messages.push({ role: 'user', content: onlyText ? parts.map((p) => p.text).join('\n') : parts });
      }
    } else if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const toolCalls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      const msg = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    }
  }

  const out = { model: body.model, messages, max_tokens: body.max_tokens, stream: !!body.stream };
  if (body.stop_sequences?.length) out.stop = body.stop_sequences;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  const tools = (body.tools || []).filter((t) => t && t.name && t.input_schema && (!t.type || t.type === 'custom'));
  if (tools.length) {
    out.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema } }));
    const tc = body.tool_choice;
    if (tc?.type === 'any') out.tool_choice = 'required';
    else if (tc?.type === 'tool') out.tool_choice = { type: 'function', function: { name: tc.name } };
    else if (tc?.type === 'none') out.tool_choice = 'none';
    if (tc?.disable_parallel_tool_use) out.parallel_tool_calls = false;
  }
  return out;
}

// ---------------------------------------------------------------- OpenAI chunks -> Anthropic stream

export async function* openaiChunksToAnthropic(chunks, { model, inputTokens = 0 }) {
  const id = rid('msg_pulse_');
  const s = { index: -1, open: null, tools: 0 };
  let finish = null;
  let usage = null;
  let outChars = 0;

  function* close() {
    if (!s.open) return;
    if (s.open.type === 'tool' && !s.open.args) {
      yield { type: 'content_block_delta', index: s.index, delta: { type: 'input_json_delta', partial_json: '{}' } };
    }
    yield { type: 'content_block_stop', index: s.index };
    s.open = null;
  }

  yield {
    type: 'message_start',
    message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } },
  };

  for await (const c of chunks) {
    if (c.usage) usage = c.usage;
    const ch = c.choices?.[0];
    if (!ch) continue;
    const d = ch.delta || {};
    if (typeof d.content === 'string' && d.content) {
      outChars += d.content.length;
      if (s.open?.type !== 'text') {
        yield* close();
        s.index++;
        s.open = { type: 'text' };
        yield { type: 'content_block_start', index: s.index, content_block: { type: 'text', text: '' } };
      }
      yield { type: 'content_block_delta', index: s.index, delta: { type: 'text_delta', text: d.content } };
    }
    if (Array.isArray(d.tool_calls)) {
      for (let k = 0; k < d.tool_calls.length; k++) {
        const tc = d.tool_calls[k];
        const key = tc.index ?? k;
        const newId = tc.id && s.open?.id && tc.id !== s.open.id;
        if (s.open?.type !== 'tool' || s.open.key !== key || newId) {
          yield* close();
          s.index++;
          s.tools++;
          s.open = { type: 'tool', key, id: tc.id, args: false };
          yield { type: 'content_block_start', index: s.index, content_block: { type: 'tool_use', id: tc.id || rid('toolu_'), name: tc.function?.name || 'tool', input: {} } };
        }
        const args = tc.function?.arguments;
        if (args) {
          outChars += args.length;
          s.open.args = true;
          yield { type: 'content_block_delta', index: s.index, delta: { type: 'input_json_delta', partial_json: typeof args === 'string' ? args : JSON.stringify(args) } };
        }
      }
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  yield* close();

  let stop = STOP_TO_ANTHROPIC[finish] || 'end_turn';
  if (s.tools > 0 && stop === 'end_turn') stop = 'tool_use';
  yield {
    type: 'message_delta',
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: usage?.completion_tokens ?? Math.ceil(outChars / 4) },
  };
  yield { type: 'message_stop' };
}

// ---------------------------------------------------------------- aggregation (non-streaming clients)

export async function aggregateOpenAI(chunks) {
  let id;
  let model;
  let created;
  let content = '';
  let finish = null;
  let usage;
  const tools = [];
  for await (const c of chunks) {
    id ??= c.id;
    model ??= c.model;
    created ??= c.created;
    if (c.usage) usage = c.usage;
    const ch = c.choices?.[0];
    if (!ch) continue;
    const d = ch.delta || ch.message || {};
    if (typeof d.content === 'string') content += d.content;
    (d.tool_calls || []).forEach((tc, k) => {
      let i = tc.index ?? k;
      if (tc.index == null && tc.id && tools[i]?.id && tools[i].id !== tc.id) i = tools.length;
      tools[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (tc.id) tools[i].id = tc.id;
      if (tc.function?.name) tools[i].function.name += tc.function.name;
      if (tc.function?.arguments) tools[i].function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
    });
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  const message = { role: 'assistant', content: content || null };
  const calls = tools.filter(Boolean);
  if (calls.length) message.tool_calls = calls.map((t) => ({ ...t, id: t.id || rid('call_') }));
  return {
    id: id || rid('chatcmpl-pulse-'),
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish || (calls.length ? 'tool_calls' : 'stop') }],
    ...(usage ? { usage } : {}),
  };
}

export async function aggregateAnthropic(events) {
  let msg = null;
  const blocks = [];
  const partial = new Map();
  for await (const e of events) {
    switch (e.type) {
      case 'message_start':
        msg = { ...e.message, content: [] };
        break;
      case 'content_block_start':
        blocks[e.index] = structuredClone(e.content_block);
        if (/tool_use$/.test(e.content_block?.type || '')) partial.set(e.index, '');
        break;
      case 'content_block_delta': {
        const b = blocks[e.index];
        const d = e.delta || {};
        if (!b) break;
        if (d.type === 'text_delta') b.text = (b.text || '') + d.text;
        else if (d.type === 'input_json_delta') partial.set(e.index, (partial.get(e.index) || '') + d.partial_json);
        else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
        else if (d.type === 'signature_delta') b.signature = d.signature;
        else if (d.type === 'citations_delta') (b.citations ||= []).push(d.citation);
        break;
      }
      case 'content_block_stop':
        if (partial.has(e.index) && blocks[e.index]) {
          const raw = partial.get(e.index);
          if (raw) blocks[e.index].input = safeJson(raw);
        }
        break;
      case 'message_delta':
        if (msg) {
          Object.assign(msg, e.delta || {});
          msg.usage = { ...(msg.usage || {}), ...(e.usage || {}) };
        }
        break;
      case 'error':
        throw new UpstreamError(502, e.error?.message || 'stream error', 'anthropic');
      default:
        break;
    }
  }
  if (!msg) throw new UpstreamError(502, 'empty response', 'anthropic');
  msg.content = blocks.filter(Boolean);
  return msg;
}
