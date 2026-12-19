import { gateway } from './app';
import type { Env } from './transport';
import { DurableBudgetStore } from '../charter/durable';
import { D1Ledger } from '../charter/reports';
export { TenantBudgetDO } from '../charter/durable';

const apps = new WeakMap<Env, ReturnType<typeof gateway>>();
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (!env.TENANT_BUDGET || !env.LEDGER)
      return Response.json(
        { error: { code: 'MISSING_BINDINGS' } },
        { status: 503 }
      );
    let app = apps.get(env);
    if (!app) {
      app = gateway({
        env,
        store: new DurableBudgetStore(env.TENANT_BUDGET),
        ledger: new D1Ledger(env.LEDGER),
      });
      apps.set(env, app);
    }
    return app.fetch(request, env, ctx);
  },
};
