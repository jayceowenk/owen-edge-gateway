import { test } from 'node:test';
import assert from 'node:assert/strict';
import { local } from './development';
import { validate } from './validation';
import {
  price,
  models,
  byId,
  usd,
  usage,
  type Tags,
  type Row,
  compare,
} from './pricing';
import { MemoryBudgetStore } from './budget';
import { mockTransport, mockEnv, mockUsage } from '../wonderwork/mock';
import { tap } from '../wonderwork/stream';
import { performance } from 'node:perf_hooks';

const base = {
  'content-type': 'application/json',
  authorization: 'Bearer local-inference',
  'x-owen-tenant': 'acme',
  'x-owen-tier': 'business',
  'x-owen-cost-center': 'finance',
  'x-owen-agent-id': 'audit',
  'x-owen-routing-mode': 'strict',
};
const prompt = {
  model: 'gpt-5.4',
  messages: [{ role: 'user', content: 'Review forecast' }],
  max_tokens: 20,
};
const tools = [
  {
    type: 'function',
    function: {
      name: 'forecast',
      parameters: {
        type: 'object',
        properties: { period: { type: 'string' } },
      },
    },
  },
];
const tags: Tags = {
  tenant: 'acme',
  tier: 'business',
  center: 'finance',
  mode: 'strict',
  critical: false,
};
const actual = usage(mockUsage)!;
const max = price(byId(prompt.model)!, validate(prompt).estimate);
function setup(failures: number[] = [], omit = false) {
  const mock = mockTransport(failures, omit);
  const env = mockEnv();
  const state = local(mock.send, undefined, env);
  const post = async (
    body: object = {},
    headers: Record<string, string> = {}
  ) =>
    state.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { ...base, ...headers },
      body: JSON.stringify({ ...prompt, ...body }),
    });
  const admin = async (path: string, patch?: object, token = 'local-admin') =>
    state.app.request('/charter/v1/' + path, {
      method: patch ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: patch && JSON.stringify(patch),
    });
  const override = (fields: object) =>
    admin('budgets/override', { tenant: 'acme', ...fields });
  return { ...state, mock, post, admin, override };
}
for (const m of models) {
  test(
    m.id +
      ' JSON and fragmented SSE retain tools, attribution and cached usage',
    async () => {
      const s = setup();
      for (const stream of [false, true]) {
        const r = await s.post(
          { stream, model: m.id, tools, tool_choice: 'auto' },
          { 'x-portkey-provider': m.family }
        );
        assert.equal(r.status, 200);
        assert.equal(
          r.headers.get('x-charter-cost-basis'),
          stream ? 'reservation' : 'measured'
        );
        if (stream) {
          const text = await r.text();
          assert.match(text, /\[DONE\]/);
          assert.ok(
            text.includes('"tool_calls"') &&
              text.includes('forecast') &&
              text.includes('Q4')
          );
          assert.ok(text.includes('"choices":[]'));
        } else {
          assert.equal(
            (await r.json<any>()).choices[0].message.tool_calls[0].function
              .name,
            'forecast'
          );
          assert.equal(
            Number(r.headers.get('x-charter-cost-usd')),
            usd(price(m, actual))
          );
        }
        await s.drain();
        const row = s.rows.at(-1)!;
        assert.equal(row.agent, 'audit');
        assert.equal(row.source, 'measured');
        assert.equal(row.cached, 20);
        assert.equal(row.family, m.family);
        assert.equal(row.cost, price(m, actual));
        assert.equal(row.alternatives.length, 5);
        assert.equal(
          new Set(row.alternatives.map((a) => byId(a.model)?.family)).size,
          5
        );
        assert.equal(s.mock.calls.at(-1)!.headers.has('x-owen-tenant'), false);
        assert.equal(
          s.mock.calls.at(-1)!.headers.has('x-owen-agent-id'),
          false
        );
      }
      assert.equal(s.rows.length, 2);
    }
  );
}
test('Google aliases bind to correct credentials and routes', async () => {
  const s = setup();
  for (const alias of ['vertex-ai', 'google-ai-studio']) {
    const r = await s.post(
      { model: 'gemini-4-neon' },
      { 'x-portkey-provider': alias }
    );
    assert.equal(r.status, 200);
    const call = s.mock.calls.at(-1)!;
    assert.equal(
      call.headers.get('authorization'),
      alias === 'vertex-ai' ? 'Bearer mock-v' : 'Bearer mock-3'
    );
    assert.equal(
      call.url.includes('aiplatform.googleapis.com'),
      alias === 'vertex-ai'
    );
  }
});
test('untrusted routes, config, host, unknown models and model spoofing fail closed', async () => {
  const s = setup();
  for (const value of [
    'openrouter',
    'azure-openai',
    '__proto__',
    'openai,google',
  ]) {
    const r = await s.post({}, { 'x-portkey-provider': value });
    assert.equal(r.status, 403);
    assert.equal(
      (await r.json<any>()).error.code,
      'PROVIDER_NOT_IN_WONDERWORK_ALLOWLIST'
    );
  }
  for (const name of ['x-portkey-config', 'x-portkey-custom-host'])
    assert.equal((await s.post({}, { [name]: '{}' })).status, 403);
  assert.equal(
    (
      await s.app.request('/v1/proxy/chat/completions', {
        method: 'POST',
        headers: base,
      })
    ).status,
    404
  );
  assert.equal((await s.post({ model: 'fake' })).status, 400);
  const config = await s.post(
    {},
    { 'x-portkey-config': JSON.stringify({ targets: [{ provider: 'other' }] }) }
  );
  assert.equal(
    (await config.json<any>()).error.code,
    'PROVIDER_NOT_IN_WONDERWORK_ALLOWLIST'
  );
  assert.equal((await s.post({}, { 'x-portkey-provider': 'xai' })).status, 403);
  assert.equal((await s.post({}, { 'x-owen-tier': 'commerce' })).status, 403);
  assert.equal(s.mock.calls.length, 0);
});
test('development exception needs both flags and never forwards a real secret', async () => {
  const s = setup();
  const header = { 'x-portkey-provider': 'other' };
  Object.assign(s.env, {
    ENVIRONMENT: 'production',
    ALLOW_DEV_PROVIDER: 'true',
    DEV_CHAT_URL: 'http://127.0.0.1:1234/chat',
  });
  assert.equal((await s.post({}, header)).status, 403);
  s.env.ENVIRONMENT = 'dev';
  assert.equal((await s.post({}, header)).status, 200);
  assert.equal(s.mock.calls[0].headers.has('authorization'), false);
});
test('service authentication and attribution are mandatory', async () => {
  const s = setup();
  assert.equal(
    (await s.post({}, { authorization: 'Bearer local-admin' })).status,
    401
  );
  for (const h of [
    'tenant',
    'tier',
    'cost-center',
    'agent-id',
    'routing-mode',
    'critical',
  ])
    assert.equal(
      (await s.post({}, { ['x-owen-' + h]: 'bad value' })).status,
      400
    );
  for (const body of [
    { max_tokens: -1 },
    { max_tokens: 0 },
    { max_completion_tokens: 1 },
    { n: 0 },
    { service_tier: 'priority' },
    { web_search_options: {} },
    { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] },
  ])
    assert.equal((await s.post(body)).status, 400);
  assert.equal(s.mock.calls.length, 0);
});
test('one concurrent reservation wins and reconciles to exact spend', async () => {
  const s = setup();
  await s.override({ dailyUsd: usd(max) });
  const responses = await Promise.all(
    Array.from({ length: 16 }, () => s.post())
  );
  assert.equal(responses.filter((r) => r.status === 200).length, 1);
  assert.equal(s.mock.calls.length, 1);
  await s.drain();
  const row = s.rows[0];
  assert.equal(row.reserved, max);
  assert.equal(row.cost, 335000);
  assert.equal(row.remaining, max - row.cost);
  await s.override({ dailyUsd: usd(row.cost) });
  const blocked = await s.post();
  assert.equal(blocked.status, 402);
  assert.equal(blocked.headers.get('x-charter-budget-remaining-usd'), '0');
  const { error } = await blocked.json<any>();
  assert.equal(error.costCenter, 'finance');
  assert.equal(error.capUsd, error.spentUsd);
  assert.equal(error.remainingUsd, 0);
  assert.equal(error.period, 'day');
  assert.ok(error.resetAt.endsWith('Z'));
  assert.equal(s.mock.calls.length, 1);
});
test('cost center cap, tenant isolation, rate limit and configurable status', async () => {
  const s = setup();
  await s.override({ costCenter: 'finance', monthlyUsd: 0 });
  s.env.BUDGET_STATUS = '429';
  const r = await s.post();
  assert.equal(r.status, 429);
  assert.equal((await r.json<any>()).error.scope, 'center');
  assert.equal(
    (await s.post({}, { 'x-owen-tenant': 'elsewhere' })).status,
    200
  );
  await s.override({ rpm: 1 });
  assert.equal(
    (await s.post({}, { 'x-owen-cost-center': 'sales' })).status,
    200
  );
  assert.equal(
    (await s.post({}, { 'x-owen-cost-center': 'sales' })).status,
    429
  );
});
test('guard at exactly 80 percent downshifts non-critical work only', async () => {
  const s = setup();
  await s.post({ model: 'claude-opus-5-5' });
  await s.drain();
  await s.override({ dailyUsd: usd(s.rows[0].cost * 1.25) });
  const mode = { 'x-owen-routing-mode': 'budget-guard' };
  const body = { model: 'claude-opus-5-5' };
  assert.equal(
    (await s.post(body, { ...mode, 'x-owen-critical': 'true' })).status,
    402
  );
  const r = await s.post(body, mode);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-charter-downgraded-from'), body.model);
  assert.equal(s.mock.calls.at(-1)!.body.model, 'claude-haiku-5-5');
});
test('lowest cost is deterministic and bounds all requested choices', async () => {
  const s = setup();
  const r = await s.post({}, { 'x-owen-routing-mode': 'lowest-cost' });
  assert.equal(r.headers.get('x-charter-model'), 'claude-haiku-5-5');
  await s.post({ n: 3 });
  await s.drain();
  assert.equal(
    s.rows[1].reserved,
    price(byId(prompt.model)!, validate({ ...prompt, n: 3 }).estimate)
  );
  assert.equal(s.mock.calls.at(-1)!.body.max_completion_tokens, 20);
});
for (const m of models.filter((x) => x.tier === 'flagship'))
  test(
    m.family + ' failover releases holds and charges only final stream',
    async () => {
      const s = setup([429, 500]);
      const r = await s.post(
        { model: m.id, stream: true },
        { 'x-owen-routing-mode': 'balanced-frontier' }
      );
      assert.equal(r.status, 200);
      assert.match(await r.text(), /\[DONE\]/);
      await s.drain();
      assert.equal(s.mock.calls.length, 3);
      assert.equal(s.rows.length, 1);
      const snapshot = await s.store.run('acme', { op: 'snapshot', tags });
      assert.ok(
        snapshot.ok &&
          snapshot.limits!.every((x) => !x.held && x.spent === s.rows[0].cost)
      );
    }
  );
test('strict rejection releases reservation, missing usage retains conservative debit', async () => {
  const s = setup([500], true);
  assert.equal((await s.post()).status, 500);
  const r = await s.post({ stream: true });
  assert.match(await r.text(), /Forecast ready ✓/);
  await s.drain();
  assert.equal(s.rows.length, 1);
  assert.equal(s.rows[0].source, 'estimated');
  assert.equal(s.rows[0].reserved, s.rows[0].cost);
  assert.equal(
    (await (await s.admin('arbitrage/report')).json<any>()).potentialSavingsUsd,
    0
  );
});
test('SSE first byte precedes tail and cancellation settles once', async () => {
  const encoded = new TextEncoder().encode('data: {"delta":"✓"}\n\n');
  let finishCount = 0;
  const stream = tap(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoded);
      },
    }),
    (u, aborted) => {
      assert.equal(aborted, true);
      finishCount++;
    }
  );
  const reader = stream.getReader();
  assert.deepEqual((await reader.read()).value, encoded);
  assert.equal(finishCount, 0);
  await reader.cancel();
  assert.equal(finishCount, 1);
});
test('UTC rollover and replay do not charge the new month', async () => {
  let now = new Date('2026-12-31T23:59:59Z');
  const rows: Row[] = [];
  const db = new MemoryBudgetStore(
    async (r) => {
      rows.push(compare(r));
    },
    () => {},
    () => now
  );
  await db.run('acme', {
    op: 'reserve',
    tags,
    id: 'one',
    model: prompt.model,
    requested: prompt.model,
    estimate: validate(prompt).estimate,
    attempts: 1,
  });
  now = new Date('2027-01-01T00:00:00Z');
  for (let i = 0; i < 2; i++)
    await db.run('acme', {
      op: 'settle',
      id: 'one',
      source: 'measured',
      usage: actual,
    });
  const r = await db.run('acme', { op: 'snapshot', tags });
  assert.ok(r.ok && r.limits!.every((x) => !x.spent && !x.held));
  assert.equal(rows.length, 1);
});
test('admin auth, safe overrides, cache audit and exact matching peer delta', async () => {
  const s = setup();
  for (const route of [
    'health',
    'spend/summary',
    'arbitrage/report',
    'budgets/override',
  ]) {
    assert.equal(
      (
        await s.admin(
          route,
          route.includes('override') ? {} : undefined,
          'local-inference'
        )
      ).status,
      401
    );
  }
  assert.equal(
    (await (await s.admin('health')).json<any>()).providers.length,
    6
  );
  assert.equal((await s.override({ dailyUsd: -1 })).status, 400);
  assert.equal((await s.override({ monthlyUsd: 0.0000000001 })).status, 400);
  await s.post();
  await s.drain();
  const spend = await (await s.admin('spend/summary')).json<any>();
  assert.equal(spend.tokens, 92);
  assert.equal(spend.groups[0].cacheHitRate, 0.25);
  assert.equal(spend.cacheSavingsUsd, 0.000045);
  await s.override({ costCenter: 'finance', monthlyUsd: 1 });
  const live = await (
    await s.admin('spend/summary?tenant=acme&tier=business&costCenter=finance')
  ).json<any>();
  assert.equal(live.currentLimits.length, 4);
  assert.equal(live.currentLimits.at(-1).utilization, 0.000335);
  const report = await (await s.admin('arbitrage/report')).json<any>();
  assert.equal(report.opportunities[0].to, 'deepseek-v4-pro');
  assert.equal(report.potentialSavingsUsd, 0.0002074);
  assert.equal(
    s.rows[0].alternatives.find((a) => a.model === 'deepseek-v4-pro')!.delta,
    207400
  );
  assert.ok(!JSON.stringify(s.rows).includes('Review forecast'));
});
test('local hot path sample with immediate JSON transport', async (t) => {
  const s = setup();
  await s.override({ rpm: 1000 });
  const times: number[] = [];
  for (let i = 0; i < 225; i++) {
    const start = performance.now();
    const r = await s.post();
    assert.equal(r.status, 200);
    if (i >= 25) times.push(performance.now() - start);
  }
  await s.drain();
  times.sort((a, b) => a - b);
  t.diagnostic(
    'Local whole-request sample (200 calls), p50 ' +
      times[100].toFixed(3) +
      ' ms, p95 ' +
      times[189].toFixed(3) +
      ' ms'
  );
});

test('tool results round trip to native Claude and capped OpenAI wire requests', async () => {
  const s = setup();
  const messages = [
    ...prompt.messages,
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          type: 'function',
          id: 't',
          function: { name: 'forecast', arguments: '{"period":"Q4"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 't', content: '42' },
  ];
  const result = await s.post({
    model: 'claude-haiku-5-5',
    messages,
    tools,
    tool_choice: { type: 'function', function: { name: 'forecast' } },
  });
  assert.equal(result.status, 200);
  const wire = s.mock.calls[0].body;
  assert.equal(wire.messages[1].content[0].input.period, 'Q4');
  assert.equal(wire.messages[2].content[0].tool_use_id, 't');
  assert.equal(wire.tool_choice.type, 'tool');
  await s.post({ messages, tools });
  assert.deepEqual(s.mock.calls[1].body.messages, messages);
});
test('identical admission amount can consume the cap in full', async () => {
  const s = setup([], true);
  await s.override({ dailyUsd: usd(max) });
  const r = await s.post();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-charter-budget-remaining-usd'), '0');
  assert.equal((await s.post()).status, 402);
  assert.equal(s.mock.calls.length, 1);
});
test('untrusted redirects cannot induce retries or credential forwarding', async () => {
  const s = setup([307]);
  const r = await s.post({}, { 'x-owen-routing-mode': 'balanced-frontier' });
  assert.equal(r.status, 502);
  assert.equal(s.mock.calls.length, 1);
});
