import crypto from 'node:crypto';

export const rid = (prefix = '') => prefix + crypto.randomBytes(9).toString('base64url');

export class UpstreamError extends Error {
  constructor(status, message, provider) {
    super(message);
    this.status = status;
    this.provider = provider;
  }
}

/** Parse a server-sent-events byte stream into { event, data } records. */
export async function* parseSSE(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let m;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const raw = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const ev = parseBlock(raw);
      if (ev) yield ev;
    }
  }
  buf += decoder.decode();
  const tail = parseBlock(buf);
  if (tail) yield tail;
}

function parseBlock(raw) {
  if (!raw || !raw.trim()) return null;
  let event = 'message';
  const data = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const i = line.indexOf(':');
    const field = i === -1 ? line : line.slice(0, i);
    let value = i === -1 ? '' : line.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length ? { event, data: data.join('\n') } : null;
}

/** Re-attach an already-consumed first item to the front of an async iterator. */
export async function* prepend(first, iter) {
  yield first;
  while (true) {
    const r = await iter.next();
    if (r.done) return;
    yield r.value;
  }
}

/** Rough token estimate (~4 chars per token). Good enough for routing and savings estimates. */
export const estimateTokens = (chars) => Math.max(0, Math.ceil(chars / 4));

export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p?.text ?? (typeof p?.content === 'string' ? p.content : textOf(p?.content))))
      .filter(Boolean)
      .join('\n');
  }
  return typeof content.text === 'string' ? content.text : '';
}

export async function readJson(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Body is not valid JSON'), { status: 400 });
  }
}
