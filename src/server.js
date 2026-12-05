import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicToOpenAI } from './anthropic.js';
import { classify } from './classifier.js';
import { saveRules, sanitizeRules } from './config.js';
import { discoverLocal } from './discovery.js';
import { handleChat, sendError } from './pipeline.js';
import { HOP_HEADER } from './providers.js';
import { FAKE_CLOUDS, FAKE_LOCALS } from './demo.js';
import { decide } from './router.js';
import { Stats } from './stats.js';
import { readJson } from './util.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d+)?$/i;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function loadStatic() {
  const dir = path.join(ROOT, 'public');
  const files = new Map();
  for (const name of fs.readdirSync(dir)) {
    const ext = path.extname(name);
    if (TYPES[ext]) files.set('/' + name, { type: TYPES[ext], body: fs.readFileSync(path.join(dir, name)) });
  }
  files.set('/', files.get('/index.html'));
  return files;
}

const publicTarget = (t) => ({ provider: t.provider, label: t.label, model: t.model, kind: t.kind });
const publicLocal = (b) => ({ provider: b.provider, label: b.label, base: b.base, models: b.models, online: b.online });

/**
 * @param {object} opts
 * @param {object} opts.rules       routing rules (see config.js)
 * @param {object[]} opts.clouds    cloud targets (from cloudProvidersFromEnv)
 * @param {object[]} [opts.locals]  pre-discovered local backends
 * @param {object[]} [opts.probes]  discovery probes (tests inject their own)
 * @param {boolean} [opts.persist]  save rule changes to ~/.pulse/config.json
 * @param {string} [opts.apiKey]    optional key clients must present on /v1/*
 */
export function createPulse({ rules, clouds = [], locals = [], probes, persist = true, apiKey = null, cloudTimeoutMs = 120_000 }) {
  const files = loadStatic();
  const sseClients = new Set();
  const app = {
    rules: sanitizeRules(rules),
    clouds,
    locals,
    stats: new Stats(),
    cloudTimeoutMs,
    privacyTerms: (process.env.PULSE_PRIVACY_TERMS || '').split(',').map((s) => s.trim()).filter(Boolean),
    port: null,
    demo: false,
    /** Anthropic clients (Claude Code) may bring their own key; use it when Pulse has none. */
    cloudsFor(req, ingress) {
      const key = req.headers['x-api-key'];
      if (ingress === 'anthropic' && !this.clouds.some((c) => c.provider === 'anthropic') && typeof key === 'string' && key.startsWith('sk-ant-')) {
        return [{ kind: 'cloud', provider: 'anthropic', label: 'Anthropic', api: 'anthropic', baseUrl: process.env.PULSE_ANTHROPIC_BASE_URL || 'https://api.anthropic.com', apiKey: key, model: 'claude-opus-5-5' }, ...this.clouds];
      }
      return this.clouds;
    },
    publicState() {
      return {
        version: VERSION,
        port: this.port,
        baseUrl: this.port ? `http://localhost:${this.port}/v1` : null,
        rules: this.rules,
        locals: this.locals.map(publicLocal),
        clouds: this.clouds.map(publicTarget),
        demo: this.demo,
        stats: this.stats.snapshot(),
      };
    },
  };

  const broadcast = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) c.write(msg);
  };
  app.stats.on('request', (e) => broadcast('request', { event: e, totals: app.stats.totals, latency: app.stats.latency() }));
  app.broadcast = broadcast;

  async function rediscover() {
    const found = await discoverLocal({ excludePorts: app.port ? [app.port] : [], ...(probes ? { probes } : {}) });
    const before = JSON.stringify(app.locals.map(publicLocal));
    app.locals = found;
    if (JSON.stringify(found.map(publicLocal)) !== before) broadcast('backends', { locals: found.map(publicLocal), clouds: app.clouds.map(publicTarget) });
    return found;
  }
  app.rediscover = rediscover;

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('x-pulse', VERSION);
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname.replace(/\/+$/, '') || '/';

    // Guard against DNS rebinding and drive-by requests from web pages: this server holds API keys.
    // A non-local Host (a tunnel, or --host) may only reach /v1/*, and only when PULSE_API_KEY is set.
    // The dashboard and its rule API stay local-only in every case.
    if (!LOCAL_HOST.test(req.headers.host || '') && !(apiKey && p.startsWith('/v1'))) {
      return json(res, 403, { error: { message: 'Host not allowed. Remote access needs PULSE_API_KEY and is limited to /v1.' } });
    }
    const origin = req.headers.origin;
    if (origin && !LOCAL_ORIGIN.test(origin)) return json(res, 403, { error: { message: 'Cross-origin requests are not allowed' } });
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'authorization,content-type,x-api-key,anthropic-version,anthropic-beta' });
      return res.end();
    }

    try {
      if (p.startsWith('/v1')) {
        if (req.headers[HOP_HEADER]) return json(res, 508, { error: { message: 'Pulse is configured to call itself. Check PULSE_*_BASE_URL / PULSE_LOCAL_URL.' } });
        if (apiKey) {
          const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key'];
          if (!sameSecret(given, apiKey)) return json(res, 401, { error: { message: 'Invalid or missing Pulse API key' } });
        }
        if (req.method === 'GET' && p === '/v1/models') return json(res, 200, modelList(app));
        if (req.method === 'POST' && p === '/v1/chat/completions') return await handleChat(app, req, res, 'openai', await readJson(req));
        if (req.method === 'POST' && p === '/v1/messages') return await handleChat(app, req, res, 'anthropic', await readJson(req));
        if (req.method === 'POST' && p === '/v1/messages/count_tokens') {
          const body = await readJson(req);
          return json(res, 200, { input_tokens: classify(anthropicToOpenAI(body)).tokens });
        }
        return json(res, 404, { error: { message: `No route for ${req.method} ${p}` } });
      }

      if (p === '/health') return json(res, 200, { ok: true, version: VERSION });

      if (p.startsWith('/pulse/api/')) {
        // State-changing dashboard calls must be JSON, which browsers cannot send cross-site without a preflight.
        if (req.method === 'POST' && !/^application\/json/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: { message: 'Use application/json' } });
        if (req.method === 'GET' && p === '/pulse/api/state') return json(res, 200, app.publicState());
        if (req.method === 'GET' && p === '/pulse/api/stream') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write(`event: state\ndata: ${JSON.stringify(app.publicState())}\n\n`);
          sseClients.add(res);
          const ping = setInterval(() => res.write(': ping\n\n'), 15000);
          req.on('close', () => {
            clearInterval(ping);
            sseClients.delete(res);
          });
          return;
        }
        if (req.method === 'POST' && p === '/pulse/api/rules') {
          app.rules = sanitizeRules(await readJson(req), app.rules);
          if (persist) saveRules(app.rules);
          broadcast('rules', app.rules);
          return json(res, 200, app.rules);
        }
        if (req.method === 'POST' && p === '/pulse/api/rediscover') {
          await rediscover();
          return json(res, 200, { locals: app.locals.map(publicLocal) });
        }
        if (req.method === 'POST' && p === '/pulse/api/classify') {
          const body = await readJson(req);
          const prompt = String(body.prompt || '').slice(0, 200_000);
          const fake = { messages: [{ role: 'user', content: body.image ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' } }] : prompt }] };
          if (body.tools) fake.tools = [{ type: 'function', function: { name: 'example_tool', parameters: { type: 'object' } } }];
          const cls = classify(fake, { extraPrivacyTerms: app.privacyTerms });
          // In demo mode with nothing real running, preview against the simulated backends.
          const simulate = app.demo && !app.locals.length && !app.clouds.length;
          const d = decide(cls, { rules: app.rules, locals: simulate ? FAKE_LOCALS : app.locals, clouds: simulate ? FAKE_CLOUDS : app.clouds, requestedModel: 'pulse-auto' });
          return json(res, 200, { classification: cls, decision: { route: d.route, reason: d.reason, pinned: d.pinned, error: d.error?.message, chain: d.chain.map(publicTarget) } });
        }
        return json(res, 404, { error: { message: 'Not found' } });
      }

      const f = req.method === 'GET' && files.get(p);
      if (f) {
        res.writeHead(200, { 'content-type': f.type, 'cache-control': 'no-cache' });
        return res.end(f.body);
      }
      return json(res, 404, { error: { message: 'Not found' } });
    } catch (e) {
      if (!res.headersSent) return json(res, e.status || 500, { error: { message: e.message } });
      res.end();
    }
  });

  app.close = () =>
    new Promise((resolve) => {
      for (const c of sseClients) c.end();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });

  return { app, server, rediscover };
}

function sameSecret(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function modelList(app) {
  const created = Math.floor(app.stats.startedAt / 1000);
  const item = (id, owned_by, display_name = id) => ({ id, object: 'model', type: 'model', created, created_at: new Date(app.stats.startedAt).toISOString(), owned_by, display_name });
  const data = [
    item('pulse-auto', 'pulse', 'Pulse · smart route'),
    item('pulse-local', 'pulse', 'Pulse · local only'),
    item('pulse-cloud', 'pulse', 'Pulse · cloud only'),
  ];
  for (const b of app.locals) for (const m of b.models) data.push(item(m.id, b.provider, `${m.id} (${b.label})`));
  for (const c of app.clouds) data.push(item(`${c.provider}/${c.model}`, c.provider, `${c.model} (${c.label})`));
  return { object: 'list', data, has_more: false, first_id: data[0].id, last_id: data[data.length - 1].id };
}

export { sendError };
