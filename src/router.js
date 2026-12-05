/*
 * Routing policy. Given a classification and what is available, return an ordered chain of
 * targets to try. The pipeline walks the chain until one backend produces its first token.
 */

const ALIASES = new Set(['', 'auto', 'pulse', 'pulse-auto', 'default']);

export function localTargets(locals, rules) {
  const all = [];
  for (const b of locals) {
    for (const m of b.models) {
      all.push({ kind: 'local', provider: b.provider, label: b.label, api: 'openai', baseUrl: b.openaiBase, apiKey: b.apiKey, model: m.id });
    }
  }
  if (rules.localModel) {
    const i = all.findIndex((t) => t.model === rules.localModel);
    if (i > 0) all.unshift(...all.splice(i, 1));
  }
  return all;
}

export function cloudTargets(clouds, rules, { ingress, requestedModel } = {}) {
  let list = clouds.map((c) => ({ ...c }));
  if (rules.cloudProvider) {
    const i = list.findIndex((c) => c.provider === rules.cloudProvider);
    if (i > 0) list.unshift(...list.splice(i, 1));
  }
  // Claude Code and other Anthropic clients always name a claude-* model. Keep routing
  // automatic, but when the request does go to Anthropic, use the model the client asked for.
  if (ingress === 'anthropic' && /^claude-/.test(requestedModel || '')) {
    const a = list.find((c) => c.provider === 'anthropic');
    if (a) a.model = requestedModel;
  }
  return list;
}

function explicitTarget(requested, locals, clouds) {
  const name = String(requested || '').trim();
  const lower = name.toLowerCase();
  if (ALIASES.has(lower)) return null;
  if (lower === 'pulse-local' || lower === 'local') return { force: 'local' };
  if (lower === 'pulse-cloud' || lower === 'cloud') return { force: 'cloud' };

  const prefixed = /^(local|ollama|lmstudio|llamacpp|anthropic|openai|gemini)\/(.+)$/i.exec(name);
  if (prefixed) {
    const [, p, model] = prefixed;
    const pl = p.toLowerCase();
    if (pl === 'local' || pl === 'ollama' || pl === 'lmstudio' || pl === 'llamacpp') {
      const t = locals.find((l) => l.model === model && (pl === 'local' || l.provider === pl));
      return t ? { target: t } : { missing: name };
    }
    const c = clouds.find((x) => x.provider === pl);
    return c ? { target: { ...c, model } } : { missing: name };
  }

  const local = locals.find((l) => l.model === name);
  if (local) return { target: local };
  const family = /^claude-/i.test(name) ? 'anthropic' : /^(gpt-|o\d|chatgpt)/i.test(name) ? 'openai' : /^gemini-/i.test(name) ? 'gemini' : null;
  if (family) {
    const c = clouds.find((x) => x.provider === family);
    return c ? { target: { ...c, model: name } } : { missing: name };
  }
  return { unknown: name };
}

/**
 * @returns {{ route: 'local'|'cloud'|null, chain: object[], reason: string, pinned: boolean,
 *            baselineModel: string, error?: {status:number, type:string, message:string} }}
 */
export function decide(cls, { rules, locals = [], clouds = [], ingress = 'openai', requestedModel = '' }) {
  const L = localTargets(locals, rules);
  const C = cloudTargets(clouds, rules, { ingress, requestedModel });
  const baselineModel = C[0]?.model || 'claude-opus-5-5';
  const out = (route, chain, reason, extra = {}) => ({ route, chain, reason, pinned: false, baselineModel, ...extra });
  const fail = (status, type, message) => out(null, [], message, { error: { status, type, message } });

  const localChain = (reason, allowFailover = rules.failover) => out('local', [L[0], ...(allowFailover ? C : [])], reason);
  const cloudChain = (reason, first = C[0]) => {
    const rest = rules.failover ? [...C.filter((c) => c !== first), ...(L[0] ? [L[0]] : [])] : [];
    return out('cloud', [first, ...rest], reason);
  };

  if (!L.length && !C.length) {
    return fail(503, 'no_backends', 'No backends available: start Ollama / LM Studio / llama.cpp, or set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY.');
  }

  const sensitive = rules.privacyGuard && cls.privacy.length > 0;
  if (sensitive) {
    if (!L.length) {
      return fail(503, 'privacy_pinned', `Privacy guard kept this prompt on-device (${cls.privacy.join(', ')}), but no local model is running.`);
    }
    return { ...out('local', [L[0]], `privacy guard: ${cls.privacy.join(', ')}`), pinned: true };
  }

  if (rules.mode === 'local') {
    if (!L.length) return fail(503, 'no_local', 'Mode is "local only" but no local model is running.');
    return out('local', [L[0]], 'mode: local only');
  }
  if (rules.mode === 'cloud') {
    if (!C.length) return fail(503, 'no_cloud', 'Mode is "cloud only" but no cloud API key is set.');
    return cloudChain('mode: cloud only');
  }

  // Anthropic clients (Claude Code) always send a claude-* name, so it is not treated as a pin.
  const anthropicAuto = ingress === 'anthropic' && /^claude-/i.test(requestedModel || '');
  if (rules.honorExplicitModels && !anthropicAuto) {
    const ex = explicitTarget(requestedModel, L, C);
    if (ex?.target) {
      const t = ex.target;
      if (t.kind === 'local') return out('local', [t, ...(rules.failover ? C : [])], `explicit model ${t.model}`);
      return cloudChain(`explicit model ${t.model}`, t);
    }
    if (ex?.force === 'local' && L.length) return localChain('pulse-local requested');
    if (ex?.force === 'cloud' && C.length) return cloudChain('pulse-cloud requested');
  }

  if (!L.length) return cloudChain('no local model running');
  if (!C.length) return out('local', [L[0]], 'no cloud key configured');

  if (cls.hasImages && rules.visionToCloud) return cloudChain('vision input');
  if (cls.hasTools && rules.toolsToCloud) return cloudChain('tool calling');
  if (cls.tokens > rules.maxLocalTokens) return cloudChain(`large context (~${cls.tokens} tok)`);
  if (cls.complexity >= rules.threshold) return cloudChain(`complexity ${cls.complexity.toFixed(2)} ≥ ${rules.threshold}`);
  return localChain(`complexity ${cls.complexity.toFixed(2)} < ${rules.threshold}`);
}
