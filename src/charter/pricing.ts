import catalog from '../../config/pricing_catalog.json';
import policies from '../../config/tier_policies.json';

export { policies };
export const version = catalog.version;
export type Model = (typeof catalog.models)[number];
export type Tier = keyof typeof policies;
export type Usage = { input: number; output: number; cached: number };
export const models = catalog.models;
export const byId = (id: string) => models.find((m) => m.id === id);
export const amount = (value: number) => Math.round(value * 1e9);
export const usd = (nano: number) => nano / 1e9;

// Rate precision is 0.001 USD per million, i.e. one nanodollar per token.
export function price(m: Model, u: Usage) {
  return (
    (u.input - u.cached) * Math.round(m.input * 1000) +
    u.cached * Math.round(m.cached * 1000) +
    u.output * Math.round(m.output * 1000)
  );
}
export function usage(raw: any): Usage | undefined {
  if (!raw) return;
  const input = raw.prompt_tokens,
    output = raw.completion_tokens;
  const cached =
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.cached_tokens ??
    0;
  if (
    [input, output, cached].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= 100000000
    ) &&
    cached <= input &&
    (input || output)
  )
    return { input, output, cached };
}

const peers = new Map(
  models.map((m) => [
    m.id,
    models.filter((x) => x.tier === m.tier && x.family !== m.family),
  ])
);
// Precompute the non-dominated alternatives for the cheap response quote.
const frontier = new Map(
  models.map((m) => {
    const others = peers.get(m.id)!;
    return [
      m.id,
      others.filter(
        (a) =>
          !others.some(
            (b) =>
              b.input < a.input && b.output < a.output && b.cached < a.cached
          )
      ),
    ];
  })
);
export function quote(m: Model, u: Usage) {
  const best = frontier
    .get(m.id)!
    .reduce((a, b) => (price(a, u) <= price(b, u) ? a : b));
  return {
    alternative: best.id,
    savings: Math.max(0, price(m, u) - price(best, u)),
  };
}
export type Tags = {
  tenant: string;
  tier: Tier;
  center: string;
  agent?: string;
  mode: string;
  critical: boolean;
};
export type Receipt = Tags &
  Usage & {
    id: string;
    at: string;
    model: string;
    family: string;
    requested: string;
    reserved: number;
    cost: number;
    utilization: number;
    remaining: number;
    source: 'measured' | 'estimated' | 'interrupted';
    attempts: number;
    version: string;
    rates: Model[];
  };
export function compare(r: Receipt) {
  const { rates, ...base } = r;
  const m = rates.find((p) => p.id === r.model)!;
  const alternatives = rates
    .filter((p) => p.family !== m.family)
    .map((p) => {
      const cost = price(p, r);
      return { model: p.id, cost, delta: r.cost - cost };
    });
  const best = alternatives.reduce((a, b) => (a.cost <= b.cost ? a : b));
  return {
    ...base,
    alternative: best.model,
    savings: Math.max(0, best.delta),
    cacheSavings: r.cached * Math.round((m.input - m.cached) * 1000),
    alternatives,
  };
}
export type Row = ReturnType<typeof compare>;
