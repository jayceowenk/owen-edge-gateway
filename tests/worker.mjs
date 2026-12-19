import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
let calls = 0;
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    scriptPath: 'build/worker/worker.js',
    compatibilityDate: '2026-06-01',
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: {
      TENANT_BUDGET: { className: 'TenantBudgetDO', useSQLite: true },
    },
    d1Databases: ['LEDGER'],
    bindings: {
      CHARTER_ADMIN_TOKEN: 'admin',
      OWEN_GATEWAY_TOKEN: 'service',
      OPENAI_API_KEY: 'stub',
      ANTHROPIC_API_KEY: 'stub',
    },
    outboundService: async (req) => {
      calls++;
      const { stream, model } = await req.json();
      if (model.startsWith('claude')) {
        const events = [
          {
            type: 'message_start',
            message: { id: 'r', model, usage: { input_tokens: 50 } },
          },
          {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'ok' },
          },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 2 },
          },
          { type: 'message_stop' },
        ];
        return new Response(
          events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
      const usage = {
        prompt_tokens: 50,
        completion_tokens: 2,
        total_tokens: 52,
      };
      if (stream)
        return new Response(
          'data: ' +
            JSON.stringify({ choices: [], usage }) +
            '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        );
      return Response.json({
        model,
        usage,
        choices: [{ message: { content: 'ok', role: 'assistant' } }],
      });
    },
  })
);
try {
  const db = await mf.getD1Database('LEDGER');
  for (const query of (
    await readFile('migrations/0001_ledger.sql', 'utf8')
  ).split(';'))
    if (query.trim()) await db.prepare(query).run();
  const root = 'https://owen.test';
  const admin = (route, body) =>
    mf.dispatchFetch(root + '/charter/v1/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer admin' },
      body: body && JSON.stringify(body),
    });
  const chat = (stream = false, model = 'gpt-5.4') =>
    mf.dispatchFetch(root + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer service',
        'x-owen-tenant': 'test',
        'x-owen-tier': 'business',
        'x-owen-cost-center': 'ops',
        'x-owen-routing-mode': 'strict',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hello' }],
        model,
        stream,
        max_tokens: 32,
      }),
    });
  assert.equal((await admin('health')).status, 200);
  const r1 = await chat();
  assert.equal(r1.status, 200, (await r1.text()) + ' calls ' + calls);
  for (const model of ['gpt-5.4', 'claude-haiku-5-5']) {
    const r = await chat(true, model);
    assert.match(await r.text(), /\[DONE\]/);
  }
  let summary;
  for (let i = 0; i < 60; i++) {
    summary = await (await admin('spend/summary')).json();
    if (summary.requests === 3) break;
    await delay(50);
  }
  assert.equal(summary.tokens, 156, JSON.stringify(summary));
  assert.equal(summary.spendUsd, 0.000316);
  assert.equal(
    (await (await admin('arbitrage/report')).json()).opportunities.length,
    1
  );
  assert.equal(
    (
      await admin('budgets/override', {
        tenant: 'test',
        dailyUsd: summary.spendUsd,
      })
    ).status,
    200
  );
  assert.equal((await chat()).status, 402);
  assert.equal(calls, 3);
  // Even with the same tenant across concurrent isolates, only one hold fits.
  assert.equal(
    (await admin('budgets/override', { tenant: 'test', dailyUsd: 0.0014 }))
      .status,
    200
  );
  const responses = await Promise.all(Array.from({ length: 8 }, () => chat()));
  assert.ok(responses.every((r) => r.status === 200 || r.status === 402));
  assert.ok(responses.some((r) => r.status === 402));
  assert.ok(responses.some((r) => r.status === 200));
  console.log(
    'Verified Worker, native and compatible streams, Durable Object admission, D1 settlement and reports.'
  );
} finally {
  await mf.dispose();
}
