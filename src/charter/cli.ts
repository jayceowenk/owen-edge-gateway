import { path, readRows } from './development';
import { aggregate, report } from './reports';
import type { Row } from './pricing';
import { pathToFileURL } from 'node:url';
export function print(rows: Row[]) {
  const { spend, arbitrage } = report(aggregate(rows));
  console.log(
    '\nCHARTER   |   ' +
      spend.requests +
      ' requests   |   ' +
      spend.tokens +
      ' tokens   |   $' +
      spend.spendUsd.toFixed(9) +
      ' USD'
  );
  console.table(
    spend.groups.map((g) => ({
      tenant: g.tenant,
      tier: g.tier,
      center: g.costCenter,
      family: g.family,
      requests: g.requests,
      USD: g.spendUsd.toFixed(9),
      cache: (g.cacheHitRate * 100).toFixed(1) + '%',
      peak: (g.peakBudgetUtilization * 100).toFixed(1) + '%',
      alert:
        g.peakBudgetUtilization >= 1
          ? 'CAP'
          : g.peakBudgetUtilization >= 0.8
            ? '80%'
            : '',
    }))
  );
  const totals = new Map<string, number>();
  for (const g of spend.groups)
    totals.set(g.family, (totals.get(g.family) ?? 0) + g.spendUsd);
  console.log(
    'Top families   ' +
      [...totals]
        .sort((a, b) => b[1] - a[1])
        .map(([f, v]) => f + ' $' + v.toFixed(9))
        .join('   ')
  );
  console.log(
    'Estimated requests ' +
      spend.estimatedRequests +
      '  |  Cache discount $' +
      spend.cacheSavingsUsd.toFixed(9) +
      '  |  Potential savings $' +
      arbitrage.potentialSavingsUsd.toFixed(9)
  );
  if (arbitrage.opportunities.length)
    console.table(
      arbitrage.opportunities
        .slice(0, 10)
        .map((g) => ({
          tenant: g.tenant,
          center: g.costCenter,
          from: g.from,
          to: g.to,
          requests: g.measuredRequests,
          savingsUSD: g.savingsUsd.toFixed(9),
        }))
    );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  print(await readRows(path));
