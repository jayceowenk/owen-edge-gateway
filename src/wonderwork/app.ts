import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { mountChat } from './chatRoute';
import { admin, authorize } from '../charter/admin';
import type { BudgetStore } from '../charter/budget';
import type { Ledger } from '../charter/reports';
import { identify, validate } from '../charter/validation';
import {
  byId,
  models,
  price,
  quote,
  usd,
  usage,
  policies,
  type Model,
  type Tags,
  type Usage,
} from '../charter/pricing';
import { credential, request, type Env, type Transport } from './transport';
import { familyFor, plan, PolicyError } from './registry';
import { tap } from './stream';
import { claudeStream, completion } from './claude';

export interface Services {
  env: Env;
  store: BudgetStore;
  ledger: Ledger;
  transport?: Transport;
  defer?: (work: Promise<void>) => void;
}
function metrics(m: Model, u: Usage, remaining: number, source: string) {
  const { alternative, savings } = quote(m, u);
  return {
    'x-charter-cost-usd': String(usd(price(m, u))),
    'x-charter-budget-remaining-usd': String(usd(remaining)),
    'x-charter-cheapest-alt-model': alternative,
    'x-charter-potential-savings-usd': String(usd(savings)),
    'x-charter-cost-basis': source,
    'x-charter-model': m.id,
    'x-portkey-provider': m.family,
  };
}
async function chat(c: Context, tags: Tags, services: Services) {
  const {
    env,
    store,
    transport = (url: string, init: RequestInit) => fetch(url, init),
  } = services;
  const payload = await c.req.json().catch(() => null);
  if (typeof payload?.provider === 'string') familyFor(payload.provider);
  const { data, limit, estimate } = validate(payload);
  const provider = c.req.header('x-portkey-provider');
  const dev = env.ENVIRONMENT === 'dev' && env.ALLOW_DEV_PROVIDER === 'true';
  const development = !!provider && familyFor(provider, dev) === 'development';
  const candidates = plan(
    tags,
    data.model,
    provider,
    estimate,
    (m) =>
      !!credential(env, m, provider) &&
      (m.family !== 'anthropic' || (data.n ?? 1) === 1),
    dev
  );
  if (!candidates.length) throw new PolicyError(503, 'NO_PROVIDER_CONFIGURED');
  const id = crypto.randomUUID();
  const run = store.run.bind(store, tags.tenant);
  for (const [i, candidate] of candidates.entries()) {
    const attempts = i + 1;
    const reserved = await run({
      op: 'reserve',
      tags,
      model: candidate.id,
      requested: data.model,
      estimate,
      attempts,
      id,
    });
    if (!reserved.ok) {
      const status =
        reserved.code === 'RATE_LIMIT' || env.BUDGET_STATUS === '429'
          ? 429
          : 402;
      throw new PolicyError(status, reserved.code, reserved.details);
    }
    const m = byId(reserved.model!)!;
    const release = () => run({ op: 'settle', id, source: 'release' });
    let wire;
    try {
      wire = await request(c, env, m, data, limit, provider, development);
    } catch (err) {
      await release();
      throw err;
    }
    const settle = async (u?: Usage, interrupted = false) => {
      const result = await run({
        op: 'settle',
        id,
        source: u ? 'measured' : interrupted ? 'interrupted' : 'estimated',
        usage: u,
      });
      if (!result.ok) throw new Error('Settlement failed');
      return result.remaining ?? 0;
    };
    let response: Response;
    try {
      response = await transport(wire.url, {
        ...wire.init,
        signal: AbortSignal.timeout(180000),
      });
    } catch (error) {
      console.error(
        'Transport failed',
        error instanceof Error ? error.name : 'Unknown'
      );
      await settle(undefined, true);
      throw new PolicyError(502, 'UPSTREAM_OUTCOME_UNKNOWN', { id });
    }
    if (!response.ok) {
      await release();
      if (
        [429, 500, 502, 503, 504].includes(response.status) &&
        attempts < candidates.length
      ) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      if (response.status < 400)
        throw new PolicyError(502, 'UPSTREAM_REDIRECT_DENIED');
      const error = await response.json<any>().catch(() => null);
      return c.json(
        {
          error: {
            message: error?.error?.message ?? 'Upstream rejected request',
            code: error?.error?.code ?? 'UPSTREAM_ERROR',
            type: error?.error?.type ?? 'upstream_error',
            param: error?.error?.param ?? null,
          },
        },
        response.status as 400
      );
    }
    const common: Record<string, string> = {
      'x-charter-request-id': id,
      'x-charter-attempts': String(attempts),
    };
    if (tags.mode === 'budget-guard' && m.id !== data.model)
      common['x-charter-downgraded-from'] = data.model;
    if (
      data.stream &&
      response.body &&
      response.headers.get('content-type')?.includes('text/event-stream')
    ) {
      let finish!: (value: Promise<number>) => void;
      const done = new Promise<number>((resolve) => {
        finish = resolve;
      }).then(() => {});
      if (services.defer) services.defer(done);
      else c.executionCtx.waitUntil(done);
      const body = wire.native ? claudeStream(response.body) : response.body;
      return new Response(
        tap(body, (u, aborted) => finish(settle(u, aborted))),
        {
          headers: {
            ...common,
            ...metrics(m, estimate, reserved.remaining!, 'reservation'),
            'content-type': 'text/event-stream',
            'cache-control': 'no-store, no-transform',
          },
        }
      );
    }
    let json;
    try {
      const raw = await response.json<any>();
      json = wire.native ? completion(raw) : raw;
      if (!Array.isArray(json.choices) || data.stream) throw new Error();
    } catch {
      await settle(undefined, true);
      throw new PolicyError(502, 'INVALID_UPSTREAM_RESPONSE', { id });
    }
    const u = usage(json.usage);
    const remaining = await settle(u);
    return Response.json(json, {
      headers: {
        ...common,
        ...metrics(m, u ?? estimate, remaining, u ? 'measured' : 'estimated'),
      },
    });
  }
  throw new PolicyError(503, 'NO_ROUTE');
}

export function gateway(services: Services) {
  const app = new Hono();
  const { env, store, ledger } = services;
  app.onError((error, c) => {
    const e =
      error instanceof PolicyError
        ? error
        : new PolicyError(503, 'GATEWAY_UNAVAILABLE');
    if ('remainingUsd' in e.details)
      c.header(
        'x-charter-budget-remaining-usd',
        String(e.details.remainingUsd)
      );
    if (!(error instanceof PolicyError))
      console.error('Owen request failed', error.name);
    return c.json(
      {
        error: {
          message: e.code,
          type: 'gateway_error',
          code: e.code,
          ...e.details,
        },
      },
      e.status as 400
    );
  });
  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set(
      'cache-control',
      c.res.headers.get('cache-control') ?? 'no-store'
    );
    for (const [key, value] of Object.entries({
      'cost-usd': '0',
      'cheapest-alt-model': 'none',
      'potential-savings-usd': '0',
      'budget-remaining-usd': 'unknown',
    })) {
      if (!c.res.headers.has('x-charter-' + key))
        c.header('x-charter-' + key, value);
    }
  });
  admin(app, env, store, ledger);
  const identities = new WeakMap<Context, Tags>();
  app.use('/v1/*', async (c, next) => {
    authorize(c.req.raw.headers, env.OWEN_GATEWAY_TOKEN);
    const headers = c.req.raw.headers;
    const provider = headers.get('x-portkey-provider');
    if (provider !== null)
      familyFor(
        provider,
        env.ENVIRONMENT === 'dev' && env.ALLOW_DEV_PROVIDER === 'true'
      );
    if (headers.has('x-portkey-config')) {
      let config;
      try {
        config = JSON.parse(headers.get('x-portkey-config')!);
      } catch {
        throw new PolicyError(400, 'INVALID_ROUTING_CONFIG');
      }
      for (const target of [
        config,
        ...(Array.isArray(config?.targets) ? config.targets : []),
      ])
        if (typeof target?.provider === 'string') familyFor(target.provider);
    }
    if (headers.has('x-portkey-config') || headers.has('x-portkey-custom-host'))
      throw new PolicyError(403, 'ROUTING_OVERRIDE_DENIED');
    identities.set(c, identify(headers));
    await next();
  });
  app.get('/v1/models', (c) => {
    const tags = identities.get(c)!;
    return c.json({
      object: 'list',
      data: models
        .filter((m) => policies[tags.tier].tiers.includes(m.tier))
        .map((m) => ({
          id: m.id,
          object: 'model',
          created: 0,
          owned_by: m.family,
        })),
    });
  });
  mountChat(
    app,
    bodyLimit({
      maxSize: 128 * 1024,
      onError: () => {
        throw new PolicyError(413, 'REQUEST_TOO_LARGE');
      },
    }),
    (c) => chat(c, identities.get(c)!, services)
  );
  app.notFound((c) => c.json({ error: { code: 'ROUTE_NOT_AVAILABLE' } }, 404));
  return app;
}
