import { usd, type Row } from './pricing';

type Group = Pick<
  Row,
  'tenant' | 'tier' | 'center' | 'family' | 'model' | 'alternative' | 'version'
> & {
  requests: number;
  input: number;
  output: number;
  cached: number;
  cost: number;
  cacheSavings: number;
  savings: number;
  estimated: number;
  estimatedCost: number;
  reserved: number;
  peak: number;
  overruns: number;
};
export interface Ledger {
  groups(month: string): Promise<Group[]>;
  health(): Promise<void>;
}
export function aggregate(rows: Row[]) {
  const map = new Map<string, Group>();
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const { tenant, tier, center, family, model, alternative, version } = r;
    const key = JSON.stringify([
      tenant,
      tier,
      center,
      family,
      model,
      alternative,
      version,
    ]);
    const g = map.get(key) ?? {
      tenant,
      tier,
      center,
      family,
      model,
      alternative,
      version,
      requests: 0,
      input: 0,
      output: 0,
      cached: 0,
      cost: 0,
      cacheSavings: 0,
      savings: 0,
      estimated: 0,
      estimatedCost: 0,
      reserved: 0,
      peak: 0,
      overruns: 0,
    };
    g.requests++;
    for (const k of [
      'input',
      'output',
      'cached',
      'cost',
      'cacheSavings',
      'reserved',
    ] as const)
      g[k] += r[k];
    if (r.source === 'measured') g.savings += r.savings;
    else {
      g.estimated++;
      g.estimatedCost += r.cost;
    }
    if (r.cost > r.reserved) g.overruns++;
    g.peak = Math.max(g.peak, r.utilization);
    map.set(key, g);
  }
  return [...map.values()];
}
export class D1Ledger implements Ledger {
  constructor(private db: D1Database) {}
  async health() {
    await this.db.prepare('SELECT id FROM receipts LIMIT 1').all();
  }
  async groups(month: string) {
    const dims = [
      'tenant',
      'tier',
      'center',
      'family',
      'model',
      'alternative',
      'version',
    ];
    const sums = [
      'input',
      'output',
      'cached',
      'cost',
      'cacheSavings',
      'reserved',
    ];
    const sql = `SELECT ${dims.map((k) => "json_extract(payload,'$." + k + "') AS " + k).join(',')},
 count(*) AS requests, ${sums.map((k) => "sum(json_extract(payload,'$." + k + "')) AS " + k).join(',')},
 sum(CASE WHEN json_extract(payload,'$.source')='measured' THEN json_extract(payload,'$.savings') ELSE 0 END) AS savings,
 sum(json_extract(payload,'$.source')!='measured') AS estimated,
 sum(CASE WHEN json_extract(payload,'$.source')!='measured' THEN json_extract(payload,'$.cost') ELSE 0 END) AS estimatedCost,
 sum(json_extract(payload,'$.cost')>json_extract(payload,'$.reserved')) AS overruns,
 max(json_extract(payload,'$.utilization')) AS peak
 FROM receipts WHERE at>=? AND at<? GROUP BY ${dims.join(',')}`;
    return (
      await this.db
        .prepare(sql)
        .bind(month, month + '~')
        .all<Group>()
    ).results;
  }
}
export function report(groups: Group[]) {
  const total = (
    key: keyof Pick<
      Group,
      | 'cost'
      | 'savings'
      | 'requests'
      | 'input'
      | 'output'
      | 'cached'
      | 'estimated'
      | 'cacheSavings'
      | 'estimatedCost'
    >
  ) => groups.reduce((n, g) => n + g[key], 0);
  const breakdown = new Map<string, Group>();
  for (const g of groups) {
    const key = JSON.stringify([g.tenant, g.tier, g.center, g.family]);
    const prev = breakdown.get(key);
    if (!prev) {
      breakdown.set(key, { ...g });
      continue;
    }
    for (const key of [
      'requests',
      'cost',
      'input',
      'output',
      'cached',
      'cacheSavings',
      'savings',
      'estimated',
      'estimatedCost',
      'overruns',
      'reserved',
    ] as const)
      prev[key] += g[key];
    prev.peak = Math.max(prev.peak, g.peak);
  }
  const spend = [...breakdown.values()]
    .sort((a, b) => b.cost - a.cost)
    .map((g) => ({
      tenant: g.tenant,
      tier: g.tier,
      costCenter: g.center,
      family: g.family,
      requests: g.requests,
      spendUsd: usd(g.cost),
      estimatedRequests: g.estimated,
      estimatedUsd: usd(g.estimatedCost),
      inputTokens: g.input,
      outputTokens: g.output,
      cachedTokens: g.cached,
      cacheHitRate: g.cached / (g.input || 1),
      cacheSavingsUsd: usd(g.cacheSavings),
      peakBudgetUtilization: g.peak,
      overruns: g.overruns,
      reservationVarianceUsd: usd(g.cost - g.reserved),
    }));
  const opportunities = groups
    .filter((g) => g.savings > 0)
    .sort((a, b) => b.savings - a.savings)
    .map((g) => ({
      tenant: g.tenant,
      tier: g.tier,
      costCenter: g.center,
      from: g.model,
      to: g.alternative,
      version: g.version,
      measuredRequests: g.requests - g.estimated,
      baselineUsd: usd(g.cost - g.estimatedCost),
      alternativeUsd: usd(g.cost - g.estimatedCost - g.savings),
      savingsUsd: usd(g.savings),
    }));
  return {
    spend: {
      requests: total('requests'),
      spendUsd: usd(total('cost')),
      estimatedRequests: total('estimated'),
      estimatedUsd: usd(total('estimatedCost')),
      tokens: total('input') + total('output'),
      cacheSavingsUsd: usd(total('cacheSavings')),
      groups: spend,
    },
    arbitrage: { potentialSavingsUsd: usd(total('savings')), opportunities },
  };
}
