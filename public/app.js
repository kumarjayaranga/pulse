// Pulse dashboard. No framework, no build step.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = { rules: {}, locals: [], clouds: [], totals: {}, latency: {}, recent: [], baseUrl: location.origin + '/v1', demo: false };

// ------------------------------------------------------------------ formatting
const fmtUsd = (v) => (v >= 100 ? `$${v.toFixed(0)}` : v >= 1 ? `$${v.toFixed(2)}` : v > 0 && v < 0.01 ? `$${v.toFixed(4)}` : `$${(v || 0).toFixed(2)}`);
const fmtNum = (v) => (v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e4 ? (v / 1e3).toFixed(1) + 'k' : Math.round(v || 0).toLocaleString());
const fmtMs = (v) => (v == null ? '–' : v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + ' s' : Math.round(v) + ' ms');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Smoothly tween a number into an element.
const tweens = new Map();
function tween(el, to, fmt) {
  const from = tweens.get(el)?.value ?? 0;
  const start = performance.now();
  const dur = reduceMotion ? 0 : 700;
  const rec = { value: to };
  tweens.set(el, rec);
  const step = (now) => {
    if (tweens.get(el) !== rec) return;
    const k = dur ? Math.min(1, (now - start) / dur) : 1;
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ------------------------------------------------------------------ flow visualizer
const stage = $('#stage');
const canvas = $('#flow');
const ctx = canvas.getContext('2d');
const POS = { apps: [0.11, 0.5], hub: [0.45, 0.5], local: [0.85, 0.22], cloud: [0.85, 0.78] };
const particles = [];
const activity = { local: 0, cloud: 0, in: 0 };
let W = 0, H = 0, dpr = 1;

function resize() {
  const r = stage.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  W = r.width;
  H = r.height;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
const pt = (k) => ({ x: POS[k][0] * W, y: POS[k][1] * H });

function curve(a, b) {
  const p0 = pt(a), p3 = pt(b);
  const dx = (p3.x - p0.x) * 0.55;
  return [p0, { x: p0.x + dx, y: p0.y }, { x: p3.x - dx, y: p3.y }, p3];
}
function bez([p0, p1, p2, p3], t) {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  };
}
function strokeCurve(c, color, width, dash = null, offset = 0) {
  ctx.beginPath();
  ctx.moveTo(c[0].x, c[0].y);
  ctx.bezierCurveTo(c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash || []);
  ctx.lineDashOffset = offset;
  ctx.stroke();
  ctx.setLineDash([]);
}

const COLORS = () => ({ local: css('--accent'), cloud: css('--cloud'), fail: css('--fail'), priv: css('--priv'), err: css('--err'), base: css('--ink-3') });
let colors = COLORS();
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => (colors = COLORS()));

function spawn(evt) {
  const kind = evt.status === 'error' ? 'err' : evt.pinned ? 'priv' : evt.failover ? 'fail' : evt.route;
  const target = evt.status === 'error' ? 'hub' : evt.route;
  particles.push({ leg: 0, t: 0, kind, target, speed: 0.022 + Math.random() * 0.008, trail: [] });
  if (evt.failover) particles.push({ leg: 1, t: 0, kind: 'fail', target: 'local', ghost: true, speed: 0.03, trail: [] });
  activity.in = 1;
}

let tick = 0;
function draw() {
  tick++;
  ctx.clearRect(0, 0, W, H);
  const cIn = [pt('apps'), { x: pt('apps').x + 60, y: pt('apps').y }, { x: pt('hub').x - 60, y: pt('hub').y }, pt('hub')];
  const cL = curve('hub', 'local');
  const cC = curve('hub', 'cloud');
  const hasLocal = state.locals.some((b) => b.models.length) || state.demo;
  const hasCloud = state.clouds.length > 0 || state.demo;

  // Base rails with a slow ambient flow.
  const off = reduceMotion ? 0 : -tick * 0.35;
  strokeCurve(cIn, withAlpha(colors.base, 0.35 + activity.in * 0.4), 1.5, [2, 7], off);
  strokeCurve(cL, withAlpha(colors.local, hasLocal ? 0.25 + activity.local * 0.6 : 0.08), 1.5 + activity.local * 1.5, [2, 7], off);
  strokeCurve(cC, withAlpha(colors.cloud, hasCloud ? 0.25 + activity.cloud * 0.6 : 0.08), 1.5 + activity.cloud * 1.5, [2, 7], off);
  activity.local *= 0.965;
  activity.cloud *= 0.965;
  activity.in *= 0.96;

  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.t += reduceMotion ? 1 : p.speed;
    const path = p.leg === 0 ? cIn : p.target === 'local' ? cL : p.target === 'cloud' ? cC : null;
    if (!path) {
      if (p.t >= 1) particles.splice(i, 1);
      continue;
    }
    const pos = bez(path, Math.min(1, p.t));
    p.trail.push(pos);
    if (p.trail.length > 14) p.trail.shift();
    const col = colors[p.kind] || colors.local;
    for (let j = 0; j < p.trail.length; j++) {
      const a = (j / p.trail.length) * (p.ghost ? 0.25 : 0.55);
      ctx.beginPath();
      ctx.arc(p.trail[j].x, p.trail[j].y, 1.5 + (j / p.trail.length) * 2.5, 0, Math.PI * 2);
      ctx.fillStyle = withAlpha(col, a);
      ctx.fill();
    }
    ctx.save();
    ctx.shadowColor = col;
    ctx.shadowBlur = 16;
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, p.ghost ? 3 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = p.ghost ? withAlpha(col, 0.5) : col;
    ctx.fill();
    ctx.restore();

    if (p.t >= 1) {
      if (p.leg === 0) {
        beat();
        if (p.target === 'hub') {
          particles.splice(i, 1);
          continue;
        }
        p.leg = 1;
        p.t = 0;
        p.trail = [];
      } else {
        if (p.ghost) flashNode('local');
        else {
          activity[p.target] = 1;
          lightNode(p.target);
        }
        particles.splice(i, 1);
      }
    }
  }
  requestAnimationFrame(draw);
}

function withAlpha(color, a) {
  if (color.startsWith('#')) {
    const h = color.length === 4 ? color.replace(/#(.)(.)(.)/, '#$1$1$2$2$3$3') : color;
    const n = parseInt(h.slice(1, 7), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  return color;
}
function beat() {
  const hub = $('.node.hub');
  hub.classList.remove('beat');
  void hub.offsetWidth;
  hub.classList.add('beat');
}
const lightTimers = {};
function lightNode(k) {
  const el = $(`.node.${k}`);
  if (!el) return;
  el.classList.add('active');
  clearTimeout(lightTimers[k]);
  lightTimers[k] = setTimeout(() => el.classList.remove('active'), 900);
}
function flashNode(k) {
  const el = $(`.node.${k}`);
  el.classList.add('flash-fail');
  setTimeout(() => el.classList.remove('flash-fail'), 700);
}

// ------------------------------------------------------------------ latency chart
const lat = $('#latency');
const lctx = lat.getContext('2d');
function drawLatency() {
  const r = lat.getBoundingClientRect();
  const d = window.devicePixelRatio || 1;
  lat.width = r.width * d;
  lat.height = r.height * d;
  lctx.setTransform(d, 0, 0, d, 0, 0);
  lctx.clearRect(0, 0, r.width, r.height);
  const items = state.recent.filter((e) => e.latencyMs != null).slice(0, 48).reverse();
  const max = Math.max(500, ...items.map((e) => e.latencyMs));
  const n = 48;
  const gap = 3;
  const bw = (r.width - gap * (n - 1)) / n;
  lctx.strokeStyle = withAlpha(colors.base, 0.25);
  lctx.setLineDash([2, 4]);
  for (const f of [0.5, 1]) {
    const y = r.height - 14 - (r.height - 24) * f;
    lctx.beginPath();
    lctx.moveTo(0, y);
    lctx.lineTo(r.width, y);
    lctx.stroke();
  }
  lctx.setLineDash([]);
  lctx.fillStyle = withAlpha(colors.base, 0.9);
  lctx.font = `10px ${css('--font')}`;
  lctx.fillText(fmtMs(max), 2, 10);
  items.forEach((e, i) => {
    const h = Math.max(3, ((r.height - 24) * Math.sqrt(e.latencyMs)) / Math.sqrt(max));
    const x = (n - items.length + i) * (bw + gap);
    const col = e.status === 'error' ? colors.err : e.failover ? colors.fail : e.route === 'local' ? colors.local : colors.cloud;
    lctx.fillStyle = withAlpha(col, 0.85);
    roundRect(lctx, x, r.height - 14 - h, bw, h, Math.min(3, bw / 2));
    if (e.ttftMs != null && e.status !== 'error') {
      const th = Math.max(2, ((r.height - 24) * Math.sqrt(e.ttftMs)) / Math.sqrt(max));
      lctx.fillStyle = withAlpha('#ffffff', 0.35);
      lctx.fillRect(x, r.height - 14 - th, bw, 1.5);
    }
  });
}
function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.lineTo(x + w, y + h);
  c.lineTo(x, y + h);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
  c.fill();
}

// ------------------------------------------------------------------ rendering
function renderTotals() {
  const t = state.totals;
  const served = (t.local || 0) + (t.cloud || 0);
  tween($('#kSaved'), t.savedUsd || 0, fmtUsd);
  const share = served ? (t.local / served) * 100 : 0;
  tween($('#kShare'), share, (v) => `${Math.round(v)}%`);
  $('#ring').style.strokeDashoffset = String(113.1 * (1 - share / 100));
  $('#kShareFoot').textContent = `${t.local || 0} of ${served} requests`;
  tween($('#kTokens'), t.tokensLocal || 0, fmtNum);
  $('#kTokensFoot').textContent = `${fmtNum(t.tokensCloud || 0)} sent to cloud`;
  tween($('#nApps'), t.requests || 0, fmtNum);
  tween($('#nLocal'), t.local || 0, fmtNum);
  tween($('#nCloud'), t.cloud || 0, fmtNum);
  $('#kFail').textContent = t.failovers || 0;
  $('#kPriv').textContent = t.privacyPinned || 0;
  $('#kErr').textContent = t.errors || 0;
  $('#kSpent').textContent = fmtUsd(t.spentUsd || 0);
  const L = state.latency.local || {}, C = state.latency.cloud || {};
  $('#kLatL').textContent = fmtMs(L.p50);
  $('#kLatC').textContent = fmtMs(C.p50);
  $('#kLatFoot').textContent = `first token: ${fmtMs(L.ttftP50)} local · ${fmtMs(C.ttftP50)} cloud`;
  const base = state.recent.find((e) => e.baselineModel)?.baselineModel || state.clouds[0]?.model || 'claude-opus-5-5';
  $('#kSavedFoot').textContent = `vs. sending it all to ${base}`;
}

function pillFor(e) {
  if (e.status === 'error') return '<span class="route-pill err">Error</span>';
  if (e.pinned) return '<span class="route-pill priv">Private</span>';
  if (e.failover) return '<span class="route-pill fail">Failover</span>';
  return e.route === 'local' ? '<span class="route-pill local">Local</span>' : '<span class="route-pill cloud">Cloud</span>';
}

function rowHtml(e, fresh) {
  const time = new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const cx = Math.round((e.complexity || 0) * 100);
  const why = e.status === 'error' ? e.error : e.reason;
  const tip = [...(e.signals || []), ...(e.attempts || []).map((a) => `tried ${a.target}: ${a.error}`)].join('\n');
  return `<tr class="${fresh ? 'fresh' : ''}" title="${esc(tip)}">
    <td class="muted">${time}</td><td>${pillFor(e)}</td>
    <td>${esc(e.model || '–')}</td>
    <td><span class="cx"><i style="width:${cx}%"></i></span>${(e.complexity ?? 0).toFixed(2)}</td>
    <td class="num">${e.status === 'error' ? '–' : fmtNum((e.tokensIn || 0) + (e.tokensOut || 0))}</td>
    <td class="num">${fmtMs(e.latencyMs)}</td>
    <td class="why">${esc(why || '')}</td></tr>`;
}

function renderLog(freshId) {
  const rows = state.recent.slice(0, 40);
  $('#log').innerHTML = rows.length
    ? rows.map((e) => rowHtml(e, e.id === freshId)).join('')
    : '<tr class="empty"><td colspan="7">Waiting for the first request… point any OpenAI- or Anthropic-compatible tool at the URL above.</td></tr>';
  $('#logCount').textContent = state.totals.requests ? `${state.totals.requests} total` : '';
}

function renderBackends() {
  const items = [];
  for (const b of state.locals) {
    items.push(`<li><span class="b-dot ${b.models.length ? 'local' : 'off'}"></span><span class="b-main"><b>${esc(b.label)}</b><span class="b-sub">${b.models.length ? esc(b.models.map((m) => m.id).join(', ')) : 'running, but no chat model pulled'}</span></span><span class="b-tag">local</span></li>`);
  }
  for (const c of state.clouds) {
    items.push(`<li><span class="b-dot cloud"></span><span class="b-main"><b>${esc(c.label)}</b><span class="b-sub">${esc(c.model)}</span></span><span class="b-tag">cloud</span></li>`);
  }
  if (!state.locals.length) items.push('<li class="hint">No local model server found. Start one and click Rescan:<br><code>ollama serve</code> then <code>ollama pull llama3.2</code>, or open LM Studio\'s server, or run <code>llama-server</code>.</li>');
  if (!state.clouds.length) items.push('<li class="hint">No cloud key set. Add <code>ANTHROPIC_API_KEY</code>, <code>OPENAI_API_KEY</code> or <code>GEMINI_API_KEY</code> to a <code>.env</code> file and restart Pulse.</li>');
  $('#backends').innerHTML = items.join('');

  const localModels = state.locals.flatMap((b) => b.models.map((m) => ({ id: m.id, label: b.label })));
  const firstLocal = localModels.find((m) => m.id === state.rules.localModel) || localModels[0];
  $('#localSub').textContent = state.demo && !firstLocal ? 'llama3.2:3b (demo)' : firstLocal ? `${firstLocal.label} · ${firstLocal.id}` : 'no model found';
  const cloud = state.clouds.find((c) => c.provider === state.rules.cloudProvider) || state.clouds[0];
  $('#cloudSub').textContent = state.demo && !cloud ? 'claude-opus-5-5 (demo)' : cloud ? `${cloud.label} · ${cloud.model}` : 'no key set';
  $('.node.local').classList.toggle('offline', !firstLocal && !state.demo);
  $('.node.cloud').classList.toggle('offline', !cloud && !state.demo);

  const sel = $('#localModel');
  sel.innerHTML = `<option value="">Auto (first found)</option>` + localModels.map((m) => `<option value="${esc(m.id)}">${esc(m.id)} · ${esc(m.label)}</option>`).join('');
  sel.value = state.rules.localModel || '';
  const cs = $('#cloudProvider');
  cs.innerHTML = `<option value="">Auto (first with a key)</option>` + state.clouds.map((c) => `<option value="${c.provider}">${esc(c.label)} · ${esc(c.model)}</option>`).join('');
  cs.value = state.rules.cloudProvider || '';
}

function setRange(el, v, min, max) {
  el.value = v;
  el.style.setProperty('--p', `${((v - min) / (max - min)) * 100}%`);
}

function renderRules() {
  const r = state.rules;
  $$('#mode button').forEach((b, i) => {
    const on = b.dataset.mode === r.mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on);
    if (on) $('.seg-thumb').style.transform = `translateX(${i * 100}%)`;
  });
  setRange($('#threshold'), r.threshold, 0, 1);
  $('#thVal').textContent = Number(r.threshold).toFixed(2);
  setRange($('#timeout'), Math.round(r.localTimeoutMs / 1000), 3, 90);
  $('#toVal').textContent = `${Math.round(r.localTimeoutMs / 1000)} s`;
  $$('[data-rule]').forEach((el) => (el.checked = !!r[el.dataset.rule]));
  if ($('#localModel').options.length) $('#localModel').value = r.localModel || '';
  if ($('#cloudProvider').options.length) $('#cloudProvider').value = r.cloudProvider || '';
}

function renderAll() {
  $('#endpoint').textContent = state.baseUrl;
  $('#version').textContent = state.version ? `· v${state.version}` : '';
  $('#demoBanner').hidden = !state.demo;
  renderRules();
  renderBackends();
  renderTotals();
  renderLog();
  drawLatency();
  renderSnippet();
}

// ------------------------------------------------------------------ rules API
let saveTimer;
async function updateRules(patch) {
  Object.assign(state.rules, patch);
  renderRules();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const res = await fetch('/pulse/api/rules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(state.rules) });
      state.rules = await res.json();
      $('#savedNote').textContent = 'saved';
      setTimeout(() => ($('#savedNote').textContent = ''), 1400);
    } catch {
      $('#savedNote').textContent = 'could not save';
    }
  }, 180);
}

$$('#mode button').forEach((b) => b.addEventListener('click', () => updateRules({ mode: b.dataset.mode })));
$('#threshold').addEventListener('input', (e) => updateRules({ threshold: Number(e.target.value) }));
$('#timeout').addEventListener('input', (e) => updateRules({ localTimeoutMs: Number(e.target.value) * 1000 }));
$$('[data-rule]').forEach((el) => el.addEventListener('change', () => updateRules({ [el.dataset.rule]: el.checked })));
$('#localModel').addEventListener('change', (e) => updateRules({ localModel: e.target.value || null }));
$('#cloudProvider').addEventListener('change', (e) => updateRules({ cloudProvider: e.target.value || null }));
$('#rescan').addEventListener('click', async () => {
  $('#rescan').textContent = 'Scanning…';
  try {
    const r = await (await fetch('/pulse/api/rediscover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    state.locals = r.locals;
    renderBackends();
  } finally {
    $('#rescan').textContent = 'Rescan';
  }
});

// ------------------------------------------------------------------ route preview
async function preview() {
  const body = { prompt: $('#previewText').value, tools: $('#pvTools').checked, image: $('#pvImage').checked };
  const r = await (await fetch('/pulse/api/classify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const c = r.classification;
  const d = r.decision;
  $('#previewOut').hidden = false;
  const pill = $('#pvRoute');
  pill.className = 'route-pill ' + (d.error ? 'err' : d.pinned ? 'priv' : d.route);
  pill.textContent = d.error ? 'Blocked' : d.pinned ? 'Private · local' : d.route === 'local' ? 'Local' : 'Cloud';
  $('#pvReason').textContent = d.error || `${d.reason}${d.chain[0] ? ` → ${d.chain[0].model}` : ''} · ${c.ms} ms`;
  const m = $('#pvMeter');
  m.style.width = `${Math.max(3, c.complexity * 100)}%`;
  m.className = c.complexity >= state.rules.threshold ? 'cloud' : '';
  $('#pvTh').style.left = `${state.rules.threshold * 100}%`;
  $('#pvSignals').innerHTML = [`~${c.tokens} tokens`, `complexity ${c.complexity.toFixed(2)}`, ...c.signals].map((s) => `<span>${esc(s)}</span>`).join('');
}
$('#previewBtn').addEventListener('click', preview);
$('#previewText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) preview();
});

// ------------------------------------------------------------------ connect snippets
let tab = 'curl';
function renderSnippet() {
  const base = state.baseUrl;
  const root = base.replace(/\/v1$/, '');
  const S = {
    curl: `curl ${base}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"pulse-auto","stream":true,\n       "messages":[{"role":"user","content":"Summarize: Pulse routes prompts."}]}'`,
    python: `from openai import OpenAI\n\nclient = OpenAI(base_url="${base}", api_key="pulse")  # any string works\nreply = client.chat.completions.create(\n    model="pulse-auto",  # or pulse-local / pulse-cloud / a model id\n    messages=[{"role": "user", "content": "Explain recursion in one line"}],\n)\nprint(reply.choices[0].message.content)`,
    claude: `# Claude Code speaks the Anthropic Messages API; Pulse serves it at /v1/messages\n# macOS / Linux\nexport ANTHROPIC_BASE_URL=${root}\nclaude\n\n# Windows PowerShell\n$env:ANTHROPIC_BASE_URL="${root}"; claude\n\n# Cloud turns use Pulse's ANTHROPIC_API_KEY (or the sk-ant key Claude Code sends).`,
    cursor: `# Cursor calls custom endpoints from its own servers, so localhost is not reachable.\n# Expose Pulse with a tunnel and protect it with a key:\n#   PULSE_API_KEY=choose-a-secret npx github:kumarjayaranga/pulse\n#   cloudflared tunnel --url ${root}\n# Cursor → Settings → Models → OpenAI API key = your PULSE_API_KEY,\n#   Override OpenAI Base URL = https://<your-tunnel>/v1, add model "pulse-auto".\n# Editors that call the API from your machine (Continue, Cline, Zed, Open WebUI)\n# can use ${base} directly.`,
  };
  $('#snippet').textContent = S[tab];
}
$$('#tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    tab = b.dataset.tab;
    $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
    renderSnippet();
  }),
);
async function copy(text, labelEl, done = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    const prev = labelEl.textContent;
    labelEl.textContent = done;
    setTimeout(() => (labelEl.textContent = prev), 1200);
  } catch {
    /* clipboard blocked */
  }
}
$('#copyEndpoint').addEventListener('click', () => copy(state.baseUrl, $('#copyLabel')));
$('#copySnippet').addEventListener('click', () => copy($('#snippet').textContent, $('#copySnippet')));

// ------------------------------------------------------------------ live stream
function applyState(s) {
  state.version = s.version;
  state.rules = s.rules;
  state.locals = s.locals;
  state.clouds = s.clouds;
  state.demo = s.demo;
  state.baseUrl = s.baseUrl || location.origin + '/v1';
  state.totals = s.stats.totals;
  state.latency = s.stats.latency;
  state.recent = s.stats.recent;
  renderAll();
}

function connect() {
  const es = new EventSource('/pulse/api/stream');
  es.addEventListener('open', () => $('#liveDot').classList.add('on'));
  es.addEventListener('error', () => $('#liveDot').classList.remove('on'));
  es.addEventListener('state', (m) => applyState(JSON.parse(m.data)));
  es.addEventListener('request', (m) => {
    const { event, totals, latency } = JSON.parse(m.data);
    state.recent.unshift(event);
    if (state.recent.length > 200) state.recent.length = 200;
    state.totals = totals;
    state.latency = latency;
    spawn(event);
    renderTotals();
    renderLog(event.id);
    drawLatency();
  });
  es.addEventListener('backends', (m) => {
    const d = JSON.parse(m.data);
    state.locals = d.locals;
    state.clouds = d.clouds;
    renderBackends();
  });
  es.addEventListener('rules', (m) => {
    state.rules = JSON.parse(m.data);
    renderRules();
    renderBackends();
  });
}

new ResizeObserver(() => {
  resize();
  drawLatency();
}).observe(document.body);
resize();
requestAnimationFrame(draw);
renderSnippet();
connect();
