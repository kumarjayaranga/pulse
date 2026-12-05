import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_RULES = Object.freeze({
  mode: 'auto', // auto | local | cloud
  threshold: 0.5, // complexity score (0..1) at or above which a prompt escalates to cloud
  privacyGuard: true, // sensitive prompts stay on-device and never fail over to cloud
  toolsToCloud: true, // agentic tool-calling requests go to cloud
  visionToCloud: true, // prompts with images go to cloud
  failover: true, // retry on the other side when a backend is down or too slow
  maxLocalTokens: 8000, // prompts larger than this escalate to cloud
  localTimeoutMs: 25000, // time-to-first-token budget for local models before failover
  honorExplicitModels: true, // a concrete model name in the request pins the route
  localModel: null, // preferred local model id (null = first discovered)
  cloudProvider: null, // anthropic | openai | gemini (null = first with a key)
});

const MODES = new Set(['auto', 'local', 'cloud']);
const CLOUDS = new Set(['anthropic', 'openai', 'gemini']);

export function sanitizeRules(input, base = DEFAULT_RULES) {
  const r = { ...base };
  const src = input && typeof input === 'object' ? input : {};
  if (MODES.has(src.mode)) r.mode = src.mode;
  if (Number.isFinite(src.threshold)) r.threshold = clamp(src.threshold, 0, 1);
  for (const k of ['privacyGuard', 'toolsToCloud', 'visionToCloud', 'failover', 'honorExplicitModels']) {
    if (typeof src[k] === 'boolean') r[k] = src[k];
  }
  if (Number.isFinite(src.maxLocalTokens)) r.maxLocalTokens = Math.round(clamp(src.maxLocalTokens, 256, 2_000_000));
  if (Number.isFinite(src.localTimeoutMs)) r.localTimeoutMs = Math.round(clamp(src.localTimeoutMs, 1000, 600_000));
  if ('localModel' in src) r.localModel = typeof src.localModel === 'string' && src.localModel ? src.localModel.slice(0, 200) : null;
  if ('cloudProvider' in src) r.cloudProvider = CLOUDS.has(src.cloudProvider) ? src.cloudProvider : null;
  return r;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function pulseHome(env = process.env) {
  return env.PULSE_HOME || path.join(os.homedir(), '.pulse');
}

export function loadRules(env = process.env) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pulseHome(env), 'config.json'), 'utf8'));
    return sanitizeRules(raw.rules);
  } catch {
    return { ...DEFAULT_RULES };
  }
}

export function saveRules(rules, env = process.env) {
  try {
    fs.mkdirSync(pulseHome(env), { recursive: true });
    fs.writeFileSync(path.join(pulseHome(env), 'config.json'), JSON.stringify({ rules }, null, 2));
    return true;
  } catch {
    return false;
  }
}

/** Load KEY=VALUE lines from .env files without overriding variables that are already set. */
export function loadEnvFiles(files, env = process.env) {
  const loaded = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/.exec(line);
      if (!m) continue;
      let v = (m[2] ?? '').trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (env[m[1]] === undefined) env[m[1]] = v;
    }
    loaded.push(file);
  }
  return loaded;
}

/**
 * Cloud providers come from environment variables only; keys are never written to disk.
 * Pulse deliberately ignores ANTHROPIC_BASE_URL / OPENAI_BASE_URL because users often point
 * those at Pulse itself, which would make Pulse call itself in a loop.
 */
export function cloudProvidersFromEnv(env = process.env) {
  const list = [];
  if (env.ANTHROPIC_API_KEY) {
    list.push({
      kind: 'cloud', provider: 'anthropic', label: 'Anthropic', api: 'anthropic',
      baseUrl: env.PULSE_ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.PULSE_ANTHROPIC_MODEL || 'claude-opus-5-5',
    });
  }
  if (env.OPENAI_API_KEY) {
    list.push({
      kind: 'cloud', provider: 'openai', label: 'OpenAI', api: 'openai',
      baseUrl: env.PULSE_OPENAI_BASE_URL || 'https://api.openai.com/v1',
      apiKey: env.OPENAI_API_KEY,
      model: env.PULSE_OPENAI_MODEL || 'gpt-5',
    });
  }
  const gemini = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (gemini) {
    list.push({
      kind: 'cloud', provider: 'gemini', label: 'Google Gemini', api: 'openai',
      baseUrl: env.PULSE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: gemini,
      model: env.PULSE_GEMINI_MODEL || 'gemini-pro-latest',
    });
  }
  return list;
}
