# Verification record

Local run on 2026-12-19 against Portkey base
`669825cbe89ee51569918b8f78a9db486fd69dd4` with Node 26.13.0 and npm 11.20.0.
Wrangler 4.176.0 built the Worker. Miniflare 5.20261216.0 ran the resulting
bundle against local workerd. No cloud deployment or paid inference occurred.

| Check | Result |
|---|---|
| `npm ci --dry-run --ignore-scripts --no-audit --no-fund --offline` | Lockfile resolves |
| `npm run typecheck` | Passed, including the new test file and upstream service tests |
| `npm run lint` | Passed across src, tests and plugins |
| `npm run test:edge` | 34 passed, zero skipped. Includes 12 models in JSON and fragmented SSE, tool calls and all six fallback paths |
| `npm run test:unit` | 217 passed in nine Jest suites, zero skipped |
| `npm run build` | Wrangler dry run passed, 112.33 KiB upload, 34.64 KiB gzip |
| `node tests/worker.mjs` | Passed with real local SQLite DO, D1, mocked outbound fetch, concurrent reservations, native Claude SSE and OpenAI JSON/SSE |
| `npm run charter:demo` | Passed on a loopback HTTP server with four tenants, four SaaS tiers and four cost centers |
| `npm run charter:report` | Passed against the accumulated JSONL ledger |

The last `npm test` run measured a median of 0.336 ms and p95 of 0.818 ms
across 200 local JSON requests after 25 warmups. This includes a mock response
and in-memory budgeting. Network, production storage I/O, provider inference
and the tail of background delivery are outside this sample.

## One simulated quarter-close run

Nine successful requests accounted for 828 tokens and $0.001485020 in
catalog spend, with $0.000238500 of cache discounts. The modeled savings
were $0.001144420. Six fast-model calls covered every family. A simulated
429 redirected GPT-5.4 to DeepSeek V4 Pro on attempt two. The demo then set
a daily limit to put the legal team's tenant at 80%. The guard moved Opus to
Haiku. Setting the limit equal to settled spend blocked call ten with 402
before any provider dispatch. CLI totals accumulate across runs.

## Limits of the evidence

* Only the deployed surface and offline unit tests are covered by the passing
  count. The legacy live gateway, external plugins and integration scenarios
  have separate setup requirements. An exploratory legacy default plugin run
  failed on stale fixtures and external dependencies. See FORK_DECISIONS.md.
* No live provider credentials were used. Token rates, model availability,
  tenant contracts, provider-specific features, latency under production load,
  network policy and credential rotation need a deployment canary.
* The Windows sandbox required a shorter writable TEMP and TMP directory
  for SQLite, and a writable Wrangler log path. Node 26 emitted a tsx
  module.register deprecation warning. CI targets Node 24.
* Exact stream costs become known after headers are sent. Where usage never
  arrives, the reservation is retained and flagged. Missing usage does not
  produce a savings recommendation.
