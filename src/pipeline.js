import { aggregateAnthropic, aggregateOpenAI, anthropicToOpenAI, openaiChunksToAnthropic } from './anthropic.js';
import { classify } from './classifier.js';
import { costUsd } from './pricing.js';
import { startUpstream } from './providers.js';
import { decide } from './router.js';
import { estimateTokens, prepend, rid, UpstreamError } from './util.js';

class FirstTokenTimeout extends Error {}

const asciiHeader = (s) => String(s).replace(/≥/g, '>=').replace(/[^\x20-\x7e]/g, '').slice(0, 200);

export function sendError(res, ingress, status, message, type = 'pulse_error') {
  if (res.headersSent) return res.end();
  const body = ingress === 'anthropic'
    ? { type: 'error', error: { type: status === 400 ? 'invalid_request_error' : 'api_error', message } }
    : { error: { message, type, code: type } };
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Watches the outgoing stream to measure time-to-first-token and token usage. */
function meter(iter, kind, m) {
  return (async function* () {
    for await (const x of iter) {
      if (kind === 'openai') {
        if (x.usage) {
          m.usageIn = x.usage.prompt_tokens ?? m.usageIn;
          m.usageOut = x.usage.completion_tokens ?? m.usageOut;
        }
        const d = x.choices?.[0]?.delta;
        const n = (d?.content?.length || 0) + (d?.tool_calls || []).reduce((a, t) => a + (t.function?.arguments?.length || 0), 0);
        if (n) {
          m.ttft ??= performance.now();
          m.outChars += n;
        }
      } else {
        if (x.type === 'message_start') {
          const u = x.message?.usage || {};
          m.usageIn = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        } else if (x.type === 'message_delta' && x.usage?.output_tokens != null) m.usageOut = x.usage.output_tokens;
        else if (x.type === 'content_block_delta') {
          m.ttft ??= performance.now();
          m.outChars += (x.delta?.text || x.delta?.partial_json || x.delta?.thinking || '').length;
        }
      }
      yield x;
    }
  })();
}

/**
 * Handle one chat request end to end: classify, decide, try targets in order until one
 * produces a first token, then stream (or aggregate) the answer in the client's own format.
 */
export async function handleChat(app, req, res, ingress, rawBody) {
  const t0 = performance.now();
  const openaiBody = ingress === 'anthropic' ? anthropicToOpenAI(rawBody) : rawBody;
  if (!Array.isArray(openaiBody.messages) || !openaiBody.messages.length) {
    return sendError(res, ingress, 400, '`messages` must be a non-empty array', 'invalid_request_error');
  }
  const wantStream = !!rawBody.stream;
  const cls = classify(openaiBody, { extraPrivacyTerms: app.privacyTerms });
  const clouds = app.cloudsFor(req, ingress);
  const decision = decide(cls, { rules: app.rules, locals: app.locals, clouds, ingress, requestedModel: rawBody.model });

  const evt = {
    id: rid('req_'), ts: Date.now(), ingress, requestedModel: rawBody.model || null, stream: wantStream,
    route: decision.route, reason: decision.reason, pinned: decision.pinned, complexity: cls.complexity,
    privacy: cls.privacy, signals: cls.signals, classifyMs: cls.ms, tokensIn: cls.tokens, tokensOut: 0,
  };

  if (decision.error) {
    app.stats.record({ ...evt, status: 'error', error: decision.error.message, latencyMs: Math.round(performance.now() - t0) });
    return sendError(res, ingress, decision.error.status, decision.error.message, decision.error.type);
  }

  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) clientGone.abort();
  });

  const attempts = [];
  let up = null;
  let target = null;
  let first = null;
  let lastErr = null;
  for (const t of decision.chain) {
    if (clientGone.signal.aborted) return;
    const ac = new AbortController();
    const onGone = () => ac.abort();
    clientGone.signal.addEventListener('abort', onGone, { once: true });
    const timeoutMs = t.kind === 'local' ? app.rules.localTimeoutMs : app.cloudTimeoutMs;
    let timer;
    try {
      const attempt = (async () => {
        const u = await startUpstream(t, {
          openaiBody,
          anthropicBody: ingress === 'anthropic' ? rawBody : null,
          clientHeaders: req.headers,
        }, ac.signal);
        const r = await u.iter.next();
        if (r.done) throw new UpstreamError(502, `${t.label} closed the stream without data`, t.provider);
        return { u, value: r.value };
      })();
      attempt.catch(() => {}); // a losing attempt may reject after the race is decided
      const timeout = new Promise((_, rej) => {
        timer = setTimeout(() => rej(new FirstTokenTimeout(`${t.label} (${t.model}) gave no first token within ${timeoutMs} ms`)), timeoutMs);
      });
      const { u, value } = await Promise.race([attempt, timeout]);
      clearTimeout(timer);
      up = u;
      first = value;
      target = t;
      break;
    } catch (e) {
      clearTimeout(timer);
      ac.abort();
      clientGone.signal.removeEventListener('abort', onGone);
      lastErr = e;
      attempts.push({ target: `${t.label} · ${t.model}`, kind: t.kind, error: e.name === 'AbortError' ? 'aborted' : e.message });
    }
  }

  if (!up) {
    const status = lastErr instanceof UpstreamError && lastErr.status >= 400 && lastErr.status < 500 ? lastErr.status : 502;
    const message = `All routes failed. ${attempts.map((a) => `${a.target}: ${a.error}`).join(' | ')}`;
    app.stats.record({ ...evt, status: 'error', error: message, attempts, latencyMs: Math.round(performance.now() - t0) });
    return sendError(res, ingress, status, message, 'upstream_unavailable');
  }

  const m = { ttft: null, outChars: 0, usageIn: null, usageOut: null };
  let stream = meter(prepend(first, up.iter), up.kind, m);
  let outKind = up.kind;
  if (ingress === 'anthropic' && up.kind === 'openai') {
    stream = openaiChunksToAnthropic(stream, { model: target.model, inputTokens: cls.tokens });
    outKind = 'anthropic';
  }
  // (ingress openai + upstream anthropic is already converted inside startUpstream)

  const routeHeaders = {
    'x-pulse-route': target.kind,
    'x-pulse-provider': target.provider,
    'x-pulse-model': asciiHeader(target.model),
    'x-pulse-reason': asciiHeader(attempts.length ? `failover after: ${attempts[0].error}` : decision.reason),
  };

  let status = 'ok';
  let streamError = null;
  try {
    if (wantStream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', ...routeHeaders });
      if (outKind === 'anthropic') {
        for await (const e of stream) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      } else {
        for await (const c of stream) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.write('data: [DONE]\n\n');
      }
      res.end();
    } else {
      const body = outKind === 'anthropic' ? await aggregateAnthropic(stream) : await aggregateOpenAI(stream);
      res.writeHead(200, { 'content-type': 'application/json', ...routeHeaders });
      res.end(JSON.stringify(body));
    }
  } catch (e) {
    status = clientGone.signal.aborted ? 'cancelled' : 'error';
    streamError = e.message;
    if (!res.headersSent) sendError(res, ingress, 502, e.message, 'upstream_error');
    else if (!res.writableEnded) {
      if (outKind === 'anthropic') res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } })}\n\n`);
      else res.write(`data: ${JSON.stringify({ error: { message: e.message, type: 'upstream_error' } })}\n\n`);
      res.end();
    }
  }

  const end = performance.now();
  const tokensIn = m.usageIn ?? cls.tokens;
  const tokensOut = m.usageOut ?? estimateTokens(m.outChars);
  const record = {
    ...evt,
    route: target.kind,
    provider: target.provider,
    providerLabel: target.label,
    model: target.model,
    failover: attempts.length > 0,
    attempts,
    status,
    error: streamError,
    tokensIn,
    tokensOut,
    latencyMs: Math.round(end - t0),
    ttftMs: m.ttft ? Math.round(m.ttft - t0) : null,
  };
  if (target.kind === 'local') {
    record.savedUsd = costUsd(decision.baselineModel, tokensIn, tokensOut);
    record.baselineModel = decision.baselineModel;
  } else {
    record.costUsd = costUsd(target.model, tokensIn, tokensOut);
  }
  app.stats.record(record);
}
