import {
  byId,
  models,
  policies,
  price,
  type Tags,
  type Model,
  type Usage,
} from '../charter/pricing';
export const WONDERWORK_ALLOWED_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'xai',
  'deepseek',
  'moonshot',
] as const;
export type Family = (typeof WONDERWORK_ALLOWED_PROVIDERS)[number];
for (const family of WONDERWORK_ALLOWED_PROVIDERS) {
  for (const tier of ['flagship', 'fast']) {
    if (
      models.filter((m) => m.family === family && m.tier === tier).length !== 1
    )
      throw new Error('Expected one ' + family + ' ' + tier + ' model');
  }
}
if (
  new Set(models.map((m) => m.id)).size !== 12 ||
  models.length !== 12 ||
  models.some(
    (m) =>
      m.cached > m.input ||
      [m.input, m.output, m.cached].some(
        (rate) => rate < 0 || !Number.isSafeInteger(rate * 1000)
      )
  )
)
  throw new Error('Invalid pricing catalog');
export const aliases = new Map([
  ['vertex-ai', 'google'],
  ['google-ai-studio', 'google'],
  ['x-ai', 'xai'],
]);
export class PolicyError extends Error {
  constructor(
    public status: number,
    public code: string,
    public details: object = {}
  ) {
    super(code);
  }
}
export function familyFor(provider: string, dev = false) {
  const name = aliases.get(provider) ?? provider;
  if (!WONDERWORK_ALLOWED_PROVIDERS.some((f) => f === name)) {
    if (dev) return 'development';
    throw new PolicyError(403, 'PROVIDER_NOT_IN_WONDERWORK_ALLOWLIST', {
      provider,
    });
  }
  return name;
}
export function plan(
  tags: Tags,
  id: string,
  provider: string | undefined,
  estimate: Usage,
  available: (m: Model) => boolean,
  dev = false
) {
  const family = provider && familyFor(provider, dev);
  const model = byId(id);
  if (!model) throw new PolicyError(400, 'UNPRICED_MODEL');
  if (family && family !== 'development' && model.family !== family)
    throw new PolicyError(403, 'MODEL_PROVIDER_MISMATCH');
  const allowed = policies[tags.tier].tiers;
  if (!allowed.includes(model.tier))
    throw new PolicyError(403, 'MODEL_TIER_DENIED');
  if (
    family === 'development' ||
    tags.mode === 'strict' ||
    tags.mode === 'budget-guard'
  )
    return [model];
  const cheapest = tags.mode === 'lowest-cost';
  const options = models.filter(
    (m) =>
      available(m) &&
      allowed.includes(m.tier) &&
      (cheapest || m.tier === model.tier)
  );
  options.sort(
    (a, b) =>
      price(a, estimate) - price(b, estimate) || a.id.localeCompare(b.id)
  );
  return cheapest ? options : [model, ...options.filter((m) => m !== model)];
}
