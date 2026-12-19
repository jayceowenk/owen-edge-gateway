import { serve } from '@hono/node-server';
import assert from 'node:assert/strict';
import { local, path } from './development';
import { mockTransport } from '../wonderwork/mock';
import { models, price, usd } from './pricing';
import { print } from './cli';

const mock = mockTransport();
const { app, env, drain, rows } = local(mock.send, path);
const server = serve({
  fetch: app.fetch,
  hostname: '127.0.0.1',
  port: 0,
  overrideGlobalObjects: false,
});
await new Promise<void>((resolve) => server.once('listening', resolve));
const address = server.address();
if (!address || typeof address === 'string')
  throw new Error('Local bind failed');
const url = 'http://127.0.0.1:' + address.port;
const admin = {
  authorization: 'Bearer ' + env.CHARTER_ADMIN_TOKEN,
  'content-type': 'application/json',
};
async function chat(
  tenant: string,
  tier: string,
  center: string,
  model: string,
  mode = 'strict',
  stream = false,
  expected = 200
) {
  const r = await fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + env.OWEN_GATEWAY_TOKEN,
      'content-type': 'application/json',
      'x-owen-tenant': tenant,
      'x-owen-tier': tier,
      'x-owen-cost-center': center,
      'x-owen-routing-mode': mode,
      'x-owen-agent-id': 'quarter-close',
    },
    body: JSON.stringify({
      model,
      stream,
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Summarize quarter-end variance.' }],
    }),
  });
  const text = await r.text();
  assert.equal(r.status, expected, text);
  if (stream) assert.ok(text.includes('[DONE]'));
  console.log(
    r.status,
    tenant,
    center,
    mode,
    r.headers.get('x-charter-model') ?? JSON.parse(text).error.code,
    'attempts',
    r.headers.get('x-charter-attempts') ?? 0
  );
  await drain();
  return r;
}
try {
  for (const [i, m] of models.filter((m) => m.tier === 'fast').entries())
    await chat(
      i % 2 ? 'atlas' : 'harbor',
      i % 2 ? 'commerce' : 'growth',
      i % 2 ? 'support' : 'engineering',
      m.id,
      'strict',
      i % 2 === 0
    );
  mock.failures.push(429);
  const fallback = await chat(
    'charter',
    'enterprise',
    'finance',
    'gpt-5.4',
    'balanced-frontier',
    true
  );
  assert.equal(fallback.headers.get('x-charter-attempts'), '2');
  const override = async (dailyUsd: number) => {
    const r = await fetch(url + '/charter/v1/budgets/override', {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ tenant: 'north', dailyUsd }),
    });
    assert.equal(r.status, 200);
  };
  const model = 'claude-opus-5-5';
  await chat('north', 'business', 'legal', model);
  const first = rows.at(-1)!.cost;
  console.log('Setting the tenant cap to place measured spend at 80%');
  await override(usd(first * 1.25));
  const guard = await chat('north', 'business', 'legal', model, 'budget-guard');
  assert.equal(guard.headers.get('x-charter-downgraded-from'), model);
  const final =
    first +
    price(models.find((m) => m.id === 'claude-haiku-5-5')!, rows.at(-1)!);
  console.log('Setting the cap to settled spend (100%)');
  await override(usd(final));
  await chat('north', 'business', 'legal', model, 'strict', false, 402);
  for (const route of ['spend/summary', 'arbitrage/report']) {
    const r = await fetch(url + '/charter/v1/' + route, { headers: admin });
    assert.equal(r.status, 200);
    await r.json();
  }
  print(rows);
} finally {
  server.close();
}
