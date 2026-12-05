import { estimateTokens, textOf } from './util.js';

/*
 * Pulse's micro-classifier: pure heuristics, no model calls, typically < 1 ms.
 * It scores three things the router cares about:
 *   complexity  0..1  how much reasoning / coding the prompt needs
 *   privacy     []    which sensitive-data detectors fired
 *   tokens      int   approximate prompt size
 */

const CODE_PATTERNS = [
  ['code block', /```/],
  ['source code', /\b(function|const|let|def|class|import|export|return|async|await|public|private|static|struct|impl|fn|package|#include)\b[^\n]*[({=:;]/],
  ['stack trace', /\bTraceback\b|\b\w*(Exception|Error):|\bstack ?trace\b|segmentation fault|\bat \w+[\w.$]* \(.+:\d+:\d+\)/i],
  ['sql', /\b(SELECT|INSERT|UPDATE|DELETE)\b[\s\S]{1,200}\b(FROM|INTO|SET|WHERE)\b/],
  ['diff', /^(\+\+\+|---|@@ )/m],
];

const HEAVY = [
  'refactor', 'architect', 'design a', 'design an', 'implement', 'optimi', 'debug', 'root cause', 'prove', 'proof',
  'derive', 'algorithm', 'big-o', 'time complexity', 'trade-off', 'tradeoff', 'step by step', 'step-by-step',
  'analy', 'evaluate', 'strategy', 'migrat', 'concurren', 'race condition', 'distributed', 'vulnerab', 'threat model',
  'benchmark', 'theorem', 'multi-step', 'end-to-end', 'production', 'scalab', 'write a function', 'write a program',
  'write code', 'unit test', 'fix the bug', 'why does', 'explain why', 'compare', 'pros and cons', 'reason about',
];

const LIGHT = [
  'translate', 'summar', 'tl;dr', 'tldr', 'rephrase', 'reword', 'rewrite', 'grammar', 'spelling', 'proofread',
  'define ', 'definition', 'what is', "what's", 'who is', 'hello', 'thanks', 'thank you', 'good morning', 'list ',
  'format', 'convert', 'classify', 'extract', 'title for', 'synonym', 'one sentence', 'one word', 'yes or no',
  'capital of', 'how do you say', 'emoji', 'tweet', 'subject line', 'shorten',
];

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const PRIVACY = [
  ['email address', (t) => /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i.test(t)],
  ['phone number', (t) => /(?<![\w.])\+\d{1,3}[\s-]?\(?\d{2,4}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}(?!\d)/.test(t)],
  ['payment card', (t) => (t.match(/\b(?:\d[ -]?){13,19}\b/g) || []).some((m) => luhn(m.replace(/\D/g, '')))],
  ['national id', (t) => /\b\d{3}-\d{2}-\d{4}\b/.test(t) || /\b\d{9}[VvXx]\b|\b(19|20)\d{10}\b/.test(t)],
  ['bank account', (t) => /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}\b/.test(t)],
  ['api key / secret', (t) => /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,})/.test(t)],
  ['private key', (t) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t)],
  ['password', (t) => /\b(password|passwd|pwd|passphrase)\s*[:=]\s*\S+/i.test(t)],
  ['health data', (t) => /\b(diagnos(is|ed)|patient|prescription|medical record|HIPAA|PHI)\b/i.test(t)],
  ['confidential', (t) => /\b(confidential|do not share|internal only|under NDA|trade secret)\b/i.test(t)],
];

function hasImage(messages) {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p && (p.type === 'image_url' || p.type === 'input_image' || p.type === 'image')),
  );
}

export function classify(body, { extraPrivacyTerms = [] } = {}) {
  const t0 = performance.now();
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const tools = Array.isArray(body?.tools) ? body.tools : [];

  let systemChars = 0;
  let totalChars = 0;
  const privateText = [];
  for (const m of messages) {
    const text = textOf(m.content) + (m.tool_calls ? JSON.stringify(m.tool_calls) : '');
    totalChars += text.length;
    if (m.role === 'system' || m.role === 'developer') systemChars += text.length;
    else if (m.role === 'user' || m.role === 'tool') privateText.push(text);
  }
  const toolChars = tools.length ? JSON.stringify(tools).length : 0;
  const tokens = estimateTokens(totalChars + toolChars);

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const prompt = textOf(lastUser?.content);
  const lower = prompt.toLowerCase();
  const signals = [];
  let score = 0.15;

  const lenScore = Math.min(1, Math.log10(estimateTokens(prompt.length) + 1) / Math.log10(3000));
  score += lenScore * 0.2;
  if (estimateTokens(prompt.length) > 600) signals.push(`long prompt (~${estimateTokens(prompt.length)} tok)`);

  const code = CODE_PATTERNS.filter(([, re]) => re.test(prompt)).map(([name]) => name);
  if (code.length) {
    score += Math.min(1, code.length / 2) * 0.3;
    signals.push(`code: ${code.join(', ')}`);
  }

  const heavy = HEAVY.filter((w) => lower.includes(w));
  if (heavy.length) {
    score += Math.min(1, heavy.length / 2) * 0.35;
    signals.push(`reasoning: ${heavy.slice(0, 3).join(', ')}`);
  }

  const light = LIGHT.filter((w) => lower.includes(w));
  if (light.length && !code.length) {
    score -= Math.min(1, light.length) * 0.2;
    signals.push(`light task: ${light.slice(0, 2).join(', ')}`);
  }

  const turns = messages.filter((m) => m.role !== 'system' && m.role !== 'developer').length;
  if (turns > 8) {
    score += 0.08;
    signals.push(`${turns}-turn conversation`);
  }
  if (estimateTokens(systemChars) > 2000) {
    score += 0.08;
    signals.push('large system prompt (agent)');
  }
  if ((prompt.match(/\?/g) || []).length > 2 || /^\s*\d+[.)]\s/m.test(prompt)) {
    score += 0.05;
    signals.push('multi-part request');
  }

  const images = hasImage(messages);
  if (images) signals.push('vision input');
  if (tools.length) signals.push(`${tools.length} tool${tools.length > 1 ? 's' : ''} available`);

  const joined = privateText.join('\n');
  const privacy = PRIVACY.filter(([, test]) => test(joined)).map(([name]) => name);
  for (const term of extraPrivacyTerms) {
    if (term && joined.toLowerCase().includes(term.toLowerCase())) privacy.push(`keyword "${term}"`);
  }
  if (privacy.length) signals.push(`sensitive: ${privacy.join(', ')}`);

  const complexity = Math.round(Math.min(1, Math.max(0, score)) * 100) / 100;
  return {
    complexity,
    tokens,
    privacy,
    hasImages: images,
    hasTools: tools.length > 0,
    signals,
    ms: Math.round((performance.now() - t0) * 1000) / 1000,
  };
}
