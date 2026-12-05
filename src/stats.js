import { EventEmitter } from 'node:events';

const RECENT = 200;

function pct(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[i]);
}

export class Stats extends EventEmitter {
  constructor() {
    super();
    this.startedAt = Date.now();
    this.totals = {
      requests: 0, local: 0, cloud: 0, failovers: 0, errors: 0, privacyPinned: 0,
      tokensLocal: 0, tokensCloud: 0, savedUsd: 0, spentUsd: 0,
    };
    this.recent = [];
  }

  record(evt) {
    const t = this.totals;
    t.requests++;
    if (evt.status === 'error') t.errors++;
    else if (evt.route === 'local') {
      t.local++;
      t.tokensLocal += (evt.tokensIn || 0) + (evt.tokensOut || 0);
      t.savedUsd += evt.savedUsd || 0;
    } else if (evt.route === 'cloud') {
      t.cloud++;
      t.tokensCloud += (evt.tokensIn || 0) + (evt.tokensOut || 0);
      t.spentUsd += evt.costUsd || 0;
    }
    if (evt.failover) t.failovers++;
    if (evt.pinned) t.privacyPinned++;
    this.recent.unshift(evt);
    if (this.recent.length > RECENT) this.recent.length = RECENT;
    this.emit('request', evt);
  }

  latency() {
    const by = (route) => this.recent.filter((e) => e.status !== 'error' && e.route === route && e.latencyMs != null);
    const summarize = (list) => {
      const lat = list.map((e) => e.latencyMs).sort((a, b) => a - b);
      const ttft = list.map((e) => e.ttftMs).filter((v) => v != null).sort((a, b) => a - b);
      return { p50: pct(lat, 50), p95: pct(lat, 95), ttftP50: pct(ttft, 50), n: lat.length };
    };
    return { local: summarize(by('local')), cloud: summarize(by('cloud')) };
  }

  snapshot() {
    return { startedAt: this.startedAt, totals: { ...this.totals }, latency: this.latency(), recent: this.recent.slice(0, 60) };
  }
}
