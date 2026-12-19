# owen-edge-gateway

A Cloudflare Worker for WonderWork chat traffic and Charter spend controls.
Forked from [Portkey AI Gateway](https://github.com/Portkey-AI/gateway) at
`669825cb`. The governed surface is OpenAI-style text chat, function tools,
streaming, model discovery and a separate internal admin API.

```text
Trusted Owen backend --> Hono --> WonderWork policy --> TenantBudgetDO
                                   |                      | reserve
                                   v                      |
                      six provider adapters <-------------+
                                   | JSON or SSE
Caller <------------------------- usage tap --> settle --> outbox --> D1
                                                          Charter reports
```

See [architecture](ARCHITECTURE.md) for lifecycle and failure handling and
[fork decisions](FORK_DECISIONS.md) for pricing, trust and compatibility limits.

## Run locally

Use Node 22.19 or newer and npm. The first install needs registry access.
The default server, demo and tests use mock transports. They need no cloud
account, Redis, provider credentials or external model calls.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run charter:demo
npm run charter:report
npm run dev
```

`npm test` runs edge cases, offline Jest tests, a Wrangler dry run and a
workerd integration with SQLite Durable Objects and D1. The demo starts its
own ephemeral loopback server, injects a 429 and changes a test cap to
demonstrate 80% and 100% utilization. Every demo run appends to the local
JSONL ledger. The CLI reads all runs. Set `CHARTER_LEDGER` to choose another
file. Default is `.charter/ledger.jsonl`. In-memory caps reset on restart.

On Windows, workerd can fail to initialize SQLite under a long temporary
directory name. If that occurs, point both TEMP and TMP at a short, writable
local directory for the test process. Set WRANGLER_LOG_PATH to a writable
log path if the default profile is restricted.

From another terminal, send a request to the mock server. On Windows use
`curl.exe` and PowerShell backticks for line continuation, or run this in Bash.

```sh
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer local-inference' \
  -H 'content-type: application/json' \
  -H 'x-owen-tenant: acme' -H 'x-owen-tier: business' \
  -H 'x-owen-cost-center: finance' -H 'x-owen-routing-mode: budget-guard' \
  -d '{"model":"gpt-5.4","max_tokens":256,"stream":true,"messages":[{"role":"user","content":"Summarize margin variance."}]}'
```

## Request contract

`GET /v1/models` and `POST /v1/chat/completions` require a trusted
server bearer token. The Owen backend must overwrite attribution and criticality
from its authenticated tenant record. Never ship this shared secret to clients.

| Header | Values |
|---|---|
| `authorization` | `Bearer <OWEN_GATEWAY_TOKEN>` |
| `x-owen-tenant` | Organization ID |
| `x-owen-tier` | `commerce`, `business`, `growth`, `enterprise` |
| `x-owen-cost-center` | Department ID |
| `x-owen-agent-id` | Optional workflow ID |
| `x-owen-routing-mode` | `strict`, `lowest-cost`, `balanced-frontier`, `budget-guard` |
| `x-owen-critical` | Optional `true` or `false`. Exempts critical work from downshifting only |
| `x-portkey-provider` | Optional family, inferred from the priced model by default |

IDs start with an ASCII letter or digit. Subsequent characters can also
include dots, underscores and hyphens, up to 64 characters total.
Family names are `openai`, `anthropic`, `google`, `xai`, `deepseek` and
`moonshot`. Google accepts `google-ai-studio` and `vertex-ai`. `x-ai`
aliases xAI. Other providers get `403 PROVIDER_NOT_IN_WONDERWORK_ALLOWLIST`.

`strict` pins the requested model. `balanced-frontier` starts with that model
and retries priced peers in the same tier on 429, 500, 502, 503 or 504.
`lowest-cost` sorts configured eligible models by estimated cost, then model ID.
`budget-guard` switches to the cheaper member of the same family at 80%.
Only use cross-provider routing with tenants that permit the corresponding
data transfers. Each attempt needs its own budget reservation.

Use [catalog model IDs](config/pricing_catalog.json). [Tier policies](config/tier_policies.json)
set USD caps, requests per minute and eligible tiers. Commerce allows fast
models only. Caps include open holds. A rejected request returns 402 with
scope, spend, held amount, required cost, cap, center and UTC reset. Set
`BUDGET_STATUS="429"` for 429 instead. Rate limits always return 429.

Responses include `x-charter-cost-usd`, `x-charter-budget-remaining-usd`,
`x-charter-cheapest-alt-model` and `x-charter-potential-savings-usd`.
For successful calls also inspect `x-charter-request-id`, `x-charter-model`,
`x-charter-attempts` and `x-charter-cost-basis`. A downgrade adds
`x-charter-downgraded-from`. SSE headers quote a **reservation**. The ledger
records final usage after streaming. JSON reports measured or estimated cost.
Non-billable responses use zero cost, `none` and `unknown` where inapplicable.

## Charter operations

All four routes require `Authorization: Bearer <CHARTER_ADMIN_TOKEN>`,
including health. The mock server uses `local-admin`. Reports default to the
current UTC month. Use `?month=YYYY-MM` for another period.

| Route | Output |
|---|---|
| `GET /charter/v1/health` | Registry, key presence, pricing version and store probes |
| `GET /charter/v1/spend/summary` | Tenant, tier, center and family spend, tokens, estimates, cache discount and peak utilization |
| `GET /charter/v1/arbitrage/report` | Ranked matched-token savings on measured traffic |
| `POST /charter/v1/budgets/override` | Partial update to tenant caps or a specific center |

For the latest four budget windows add
`?tenant=acme&tier=business&costCenter=finance` to the summary route.
Historical spend and current limits are separate fields. A center defaults
to the tenant ceilings. Use a zero cap to pause admission. Omit `costCenter`
to update a tenant, optionally including `rpm`.

```sh
curl http://127.0.0.1:8787/charter/v1/budgets/override \
  -H 'authorization: Bearer local-admin' -H 'content-type: application/json' \
  -d '{"tenant":"acme","costCenter":"finance","dailyUsd":12,"monthlyUsd":180}'
curl -H 'authorization: Bearer local-admin' http://127.0.0.1:8787/charter/v1/spend/summary
```

## Cloudflare deployment

1. Review each model ID, regional availability, rate and tenant policy.
   Create the database with `npx wrangler d1 create charter-ledger` and
   replace the zero UUID in [wrangler.toml](wrangler.toml). The DO migration
   is already declared. KV is an optional commented stub.
2. Apply `npx wrangler d1 migrations apply charter-ledger --remote`.
   To exercise local bindings use `--local` and `npm run dev:workerd`.
   The Wrangler server uses real provider transport if keys are supplied.
3. Use `npx wrangler secret put NAME` for each secret listed below. Use
   distinct service and admin secrets. Keep development secrets in ignored
   `.dev.vars`. Missing tokens fail closed.
4. Run `npm run build` and review the dry run. Use `npm run deploy` after
   provisioning. Public workers.dev and preview URLs are disabled. Attach
   a private service binding or your controlled ingress, restrict the admin
   prefix to operators, then verify health and a low-cap canary per family.

```text
OWEN_GATEWAY_TOKEN   CHARTER_ADMIN_TOKEN
OPENAI_API_KEY       ANTHROPIC_API_KEY     GOOGLE_API_KEY
XAI_API_KEY          DEEPSEEK_API_KEY      MOONSHOT_API_KEY
```

For Vertex also set `VERTEX_PROJECT` and provide a refreshed
`VERTEX_ACCESS_TOKEN` through your credential rotation process.
The gateway never forwards the Owen bearer token. Use the dedicated Worker
entry in Wrangler. Legacy Portkey Node, proxy and Docker entry points do
not provide these controls.

## Sync upstream

Keep the original repository as `upstream`. If using the ZIP, first clone
the upstream repository and apply the source tree on a branch at `669825cb`.
Save local work before merging.

```sh
git fetch upstream
git merge upstream/main
npm ci
npm run typecheck
npm run lint
npm test
npm run charter:demo
```

Review the shared chat registration, selected provider API paths, Wrangler
bindings, package scripts, tests and workflows on every merge. Retain the
MIT [license](LICENSE). The upstream plugin and credential suites are separate
maintenance commands, `npm run test:plugins` and `npm run test:gateway`.
