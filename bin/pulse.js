#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { cloudProvidersFromEnv, loadEnvFiles, loadRules, pulseHome } from '../src/config.js';
import { startDemo } from '../src/demo.js';
import { discoverLocal } from '../src/discovery.js';
import { createPulse, VERSION } from '../src/server.js';

const HELP = `
Pulse ${VERSION} — local-to-cloud AI smart router

Usage: pulse [options]

  --port <n>       Port to listen on (default 8080, or PULSE_PORT). If taken, the next free port is used.
  --host <addr>    Interface to bind (default 127.0.0.1). Binding elsewhere requires PULSE_API_KEY.
  --no-open        Do not open the dashboard in a browser.
  --demo           Feed the dashboard with simulated traffic (no model calls).
  -v, --version    Print the version.
  -h, --help       Show this help.

Cloud keys (environment or a .env file in the current folder or ~/.pulse/.env):
  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY
Docs: https://github.com/kumarjayaranga/pulse
`;

function parseArgs(argv) {
  const o = { open: true, demo: false, port: null, host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') o.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) o.port = Number(a.slice(7));
    else if (a === '--host') o.host = argv[++i];
    else if (a.startsWith('--host=')) o.host = a.slice(7);
    else if (a === '--no-open') o.open = false;
    else if (a === '--demo') o.demo = true;
    else if (a === '-v' || a === '--version') o.version = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else {
      console.error(`Unknown option: ${a}\n${HELP}`);
      process.exit(2);
    }
  }
  return o;
}

const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { lime: (s) => `\x1b[38;2;167;215;7m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m` }
  : { lime: String, dim: String, bold: String, red: String };

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  } catch {
    /* no browser available */
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return console.log(HELP);
  if (args.version) return console.log(VERSION);

  const envFiles = loadEnvFiles([path.join(process.cwd(), '.env'), path.join(pulseHome(), '.env')]);
  const local = /^(127\.0\.0\.1|localhost|::1)$/.test(args.host);
  const apiKey = process.env.PULSE_API_KEY || null;
  if (!local && !apiKey) {
    console.error(c.red(`Refusing to bind ${args.host} without PULSE_API_KEY: anyone on the network could spend your cloud credits.`));
    process.exit(1);
  }

  const clouds = cloudProvidersFromEnv();
  const locals = await discoverLocal();
  const { app, server, rediscover } = createPulse({ rules: loadRules(), clouds, locals, apiKey, allowRemote: !local });

  const wanted = args.port || Number(process.env.PULSE_PORT) || 8080;
  let port;
  for (let p = wanted; p < wanted + 20; p++) {
    try {
      port = await listen(server, p, args.host);
      break;
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || args.port) {
        console.error(c.red(`Cannot listen on ${args.host}:${p}: ${e.message}`));
        process.exit(1);
      }
    }
  }
  if (!port) {
    console.error(c.red(`No free port between ${wanted} and ${wanted + 19}.`));
    process.exit(1);
  }
  app.port = port;
  // Re-run discovery now that our own port is known, then keep the list fresh.
  await rediscover();
  setInterval(() => rediscover().catch(() => {}), 15000).unref();
  if (args.demo) startDemo(app);

  const base = `http://localhost:${port}`;
  const line = (k, v) => console.log(`  ${c.dim(k.padEnd(10))} ${v}`);
  console.log(`\n  ${c.lime('●')} ${c.bold('Pulse')} ${c.dim('v' + VERSION)}  ${c.dim('local-to-cloud AI router')}\n`);
  line('API', c.bold(`${base}/v1`) + c.dim('   (OpenAI + Anthropic compatible)'));
  line('Dashboard', base);
  if (port !== wanted) line('Note', c.dim(`port ${wanted} was busy (llama.cpp uses 8080 by default), so Pulse took ${port}`));
  console.log('');
  if (app.locals.length) {
    for (const b of app.locals) {
      line('Local', `${c.lime('●')} ${b.label} ${c.dim(b.base)}  ${b.models.length ? b.models.map((m) => m.id).slice(0, 4).join(', ') + (b.models.length > 4 ? ` +${b.models.length - 4}` : '') : c.dim('no chat models pulled yet')}`);
    }
  } else line('Local', c.dim('none found — start Ollama (ollama serve), LM Studio or llama.cpp; Pulse rescans every 15 s'));
  if (clouds.length) for (const k of clouds) line('Cloud', `${c.lime('●')} ${k.label} ${c.dim(k.model)}`);
  else line('Cloud', c.dim('no keys — set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY to enable escalation'));
  if (envFiles.length) line('Env', c.dim(envFiles.join(', ')));
  if (args.demo) line('Demo', c.lime('simulated traffic is ON (no model calls)'));
  console.log(`\n  ${c.dim('Built by Kumar Jayaranga · kumarjayaranga.com')}\n`);

  if (args.open && !process.env.CI) openBrowser(base);

  // Model names move fast. Check each configured cloud model against the provider's list.
  for (const k of clouds) {
    checkCloudModel(k).then((msg) => msg && line('Warning', c.red(msg)), () => {});
  }

  const shutdown = () => {
    app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function checkCloudModel(k) {
  const env = { anthropic: 'PULSE_ANTHROPIC_MODEL', openai: 'PULSE_OPENAI_MODEL', gemini: 'PULSE_GEMINI_MODEL' }[k.provider];
  const isAnthropic = k.api === 'anthropic';
  const url = k.baseUrl.replace(/\/+$/, '') + (isAnthropic ? '/v1/models?limit=1000' : '/models');
  const headers = isAnthropic ? { 'x-api-key': k.apiKey, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${k.apiKey}` };
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (res.status === 401 || res.status === 403) return `${k.label} rejected the API key (${res.status}).`;
  if (!res.ok) return null;
  const ids = ((await res.json()).data || []).map((m) => String(m.id).replace(/^models\//, ''));
  if (ids.length && !ids.includes(k.model)) {
    return `${k.label} does not list "${k.model}". Set ${env} to one of: ${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ', …' : ''}`;
  }
  return null;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
