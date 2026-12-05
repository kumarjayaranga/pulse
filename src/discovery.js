/*
 * Zero-config discovery of local model servers. Every probe is a quick GET with a short
 * timeout against localhost; nothing leaves the machine.
 */

const NON_CHAT = /(embed|bge-|e5-|minilm|rerank|whisper|clip|nomic-embed|tts)/i;

function ollamaBase(env) {
  let h = env.OLLAMA_HOST || 'http://127.0.0.1:11434';
  if (!/^https?:\/\//.test(h)) h = 'http://' + h;
  return h.replace(/\/+$/, '').replace('://0.0.0.0', '://127.0.0.1');
}

export function defaultProbes(env = process.env) {
  const probes = [
    {
      provider: 'ollama', label: 'Ollama', base: ollamaBase(env), path: '/api/tags',
      parse: (j) => (j.models || []).map((m) => ({ id: m.name || m.model, size: m.size })),
      openaiBase: (b) => b + '/v1',
    },
    { provider: 'lmstudio', label: 'LM Studio', base: 'http://127.0.0.1:1234', path: '/v1/models', parse: openaiModels, openaiBase: (b) => b + '/v1' },
    { provider: 'llamacpp', label: 'llama.cpp', base: 'http://127.0.0.1:8080', path: '/v1/models', parse: openaiModels, openaiBase: (b) => b + '/v1' },
    { provider: 'llamacpp', label: 'llama.cpp', base: 'http://127.0.0.1:8081', path: '/v1/models', parse: openaiModels, openaiBase: (b) => b + '/v1' },
  ];
  // Any other OpenAI-compatible local server (vLLM, Jan, LocalAI, ...), e.g. http://127.0.0.1:8000/v1
  for (const [i, url] of (env.PULSE_LOCAL_URLS || env.PULSE_LOCAL_URL || '').split(',').map((s) => s.trim()).filter(Boolean).entries()) {
    const base = url.replace(/\/+$/, '').replace(/\/v1$/, '');
    probes.push({ provider: 'custom', label: i ? `Custom ${i + 1}` : 'Custom', base, path: '/v1/models', parse: openaiModels, openaiBase: (b) => b + '/v1', apiKey: env.PULSE_LOCAL_API_KEY });
  }
  return probes;
}

function openaiModels(j) {
  return (j.data || j.models || []).map((m) => ({ id: m.id || m.name || m.model }));
}

async function probe(p, timeoutMs, fetchImpl) {
  const res = await fetchImpl(p.base + p.path, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {},
  });
  if (!res.ok || res.headers.get('x-pulse')) return null; // never discover ourselves
  const models = p.parse(await res.json()).filter((m) => m.id && !NON_CHAT.test(m.id));
  return { provider: p.provider, label: p.label, base: p.base, openaiBase: p.openaiBase(p.base), apiKey: p.apiKey, models, online: true };
}

/**
 * @param {{ excludePorts?: number[], timeoutMs?: number, probes?: object[], fetchImpl?: typeof fetch }} opts
 */
export async function discoverLocal({ excludePorts = [], timeoutMs = 900, probes = defaultProbes(), fetchImpl = fetch } = {}) {
  const active = probes.filter((p) => {
    try {
      const u = new URL(p.base);
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      return !(/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) && excludePorts.includes(port));
    } catch {
      return false;
    }
  });
  const results = await Promise.all(active.map((p) => probe(p, timeoutMs, fetchImpl).catch(() => null)));
  const seen = new Set();
  return results.filter((r) => {
    if (!r || seen.has(r.base)) return false;
    seen.add(r.base);
    return true;
  });
}
