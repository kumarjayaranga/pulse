/*
 * List prices in USD per 1M tokens: [input, output].
 * Used only to ESTIMATE spend and savings on the dashboard. Prices change; override with
 * PULSE_PRICES='{"my-model":[1,2]}' or edit this table. Longest matching prefix wins.
 */
export const PRICES = {
  'claude-fable-5-2': [8, 40],
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-opus-4': [5, 25],
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5': [2, 10],
  'claude-sonnet-4': [3, 15],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-haiku-4': [1, 5],
  'gpt-5-nano': [0.05, 0.4],
  'gpt-5-mini': [0.25, 2],
  'gpt-5': [1.25, 10],
  'gpt-4.1': [2, 8],
  'gpt-4o': [2.5, 10],
  'gemini-pro-latest': [1.25, 10],
  'gemini-flash-latest': [0.3, 2.5],
  'gemini-2.5-pro': [1.25, 10],
  'gemini-2.5-flash': [0.3, 2.5],
};

const FALLBACK = [3, 15];

let overrides = {};
try {
  if (process.env.PULSE_PRICES) overrides = JSON.parse(process.env.PULSE_PRICES);
} catch {
  overrides = {};
}

export function priceFor(model = '') {
  const table = { ...PRICES, ...overrides };
  const id = String(model).toLowerCase().replace(/^[a-z]+\//, '');
  let best = null;
  for (const key of Object.keys(table)) {
    if (id.startsWith(key) && (!best || key.length > best.length)) best = key;
  }
  return best ? table[best] : FALLBACK;
}

export function costUsd(model, tokensIn, tokensOut) {
  const [pin, pout] = priceFor(model);
  return (tokensIn * pin + tokensOut * pout) / 1_000_000;
}
