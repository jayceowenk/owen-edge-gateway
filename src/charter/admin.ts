import type { Hono } from 'hono';
import type { BudgetStore } from './budget';
import { version, models, usd } from './pricing';
import { type Ledger, report } from './reports';
import { overrideSchema, parse, name, tier } from './validation';
import {
  WONDERWORK_ALLOWED_PROVIDERS,
  PolicyError,
} from '../wonderwork/registry';
import { credential, type Env } from '../wonderwork/transport';

export function authorize(headers: Headers, secret?: string) {
  if (!secret || headers.get('authorization') !== 'Bearer ' + secret)
    throw new PolicyError(401, 'UNAUTHORIZED');
}
export function admin(app: Hono, env: Env, store: BudgetStore, ledger: Ledger) {
  const root = '/charter/v1';
  app.use(root + '/*', async (c, next) => {
    authorize(c.req.raw.headers, env.CHARTER_ADMIN_TOKEN);
    await next();
  });
  app.get(root + '/health', async (c) => {
    const result = await store.run('_health', { op: 'health' });
    await ledger.health();
    return c.json({
      version,
      pricingCatalogVersion: version,
      budgetStore: result.ok ? 'healthy' : 'unavailable',
      ledger: 'healthy',
      providers: WONDERWORK_ALLOWED_PROVIDERS.map((family) => ({
        family,
        configured: !!credential(env, models.find((m) => m.family === family)!),
      })),
    });
  });
  app.post(root + '/budgets/override', async (c) => {
    const patch = parse(overrideSchema, await c.req.json().catch(() => null));
    return c.json(await store.run(patch.tenant, { op: 'override', patch }));
  });
  for (const [path, key] of [
    ['spend/summary', 'spend'],
    ['arbitrage/report', 'arbitrage'],
  ] as const) {
    app.get(root + '/' + path, async (c) => {
      const month =
        c.req.query('month') ?? new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
        throw new PolicyError(400, 'INVALID_MONTH');
      const all = await ledger.groups(month);
      if (key === 'spend' && c.req.query('tenant') !== undefined) {
        const tenant = parse(name, c.req.query('tenant'));
        const center = parse(name, c.req.query('costCenter'));
        const currentTier = parse(tier, c.req.query('tier'));
        const snapshot = await store.run(tenant, {
          op: 'snapshot',
          tags: {
            tenant,
            tier: currentTier,
            center,
            mode: 'strict',
            critical: false,
          },
        });
        if (!snapshot.ok) throw new PolicyError(503, 'SNAPSHOT_UNAVAILABLE');
        const groups = all.filter(
          (g) =>
            g.tenant === tenant && g.center === center && g.tier === currentTier
        );
        const currentLimits = snapshot.limits!.map(
          ({ scope, period, reset, spent, held, cap }) => ({
            scope,
            period,
            reset,
            spentUsd: usd(spent),
            reservedUsd: usd(held),
            capUsd: usd(cap),
            utilization: cap ? (spent + held) / cap : 1,
          })
        );
        return c.json({ month, ...report(groups).spend, currentLimits });
      }
      return c.json({ month, ...report(all)[key] });
    });
  }
}
