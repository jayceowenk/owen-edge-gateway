# Fork decisions

## Five features implemented in this fork

1. **Budget guard** keeps the same provider when switching to its fast model.
   Use the most constrained day or month, including center limits. Preserve an
   explicit critical-work exemption from downshifting. It never bypasses caps.
2. **Cache audit** reports cached input share and avoided input spend. Distinguish
   actual cache discounts from savings that would require a model change.
3. **Recoverable spend report** ranks center and model migrations using matched
   token counts. Include all five peer deltas, including more expensive choices.
   These are rate-card scenarios. Quality, retokenization and negotiated rates
   require separate validation.
4. **Reconciliation audit** records the reservation, usage source and variance
   for each request. Show estimated traffic separately so a CFO can find gaps.
5. **Durable delivery** couples a settlement to a retryable tenant outbox.
   Use idempotent D1 inserts so a lost acknowledgment cannot double bill.

## Trade-offs

* A narrow Worker entry point avoids shipping the entire registry, Node UI
  and unrestricted proxy. Upstream code stays in the repository. Portkey
  configuration trees, arbitrary credentials, plugins and non-chat endpoints
  are deliberately outside the governed surface.
* Use the OpenAI chat wire format where supported. This keeps new tool fields and
  empty choices intact and avoids a second SSE serialization. Provider support
  for individual model parameters still varies.
* A single tenant coordinator serializes admission per tenant, with extra I/O
  for a hot tenant. Independent tenants scale separately. Local memory is
  process-scoped and cannot be shared between replicas.
* Pre-flight input tokens are an estimate. Reserve conservatively, constrain
  billable features and surface any overrun instead of clipping invoices.
  Keep unknown outcomes charged after disconnects.
* Cheap synchronous header quotes and asynchronous full comparisons serve
  different consumers. A final SSE invoice cannot be sent as an HTTP header
  without buffering the response. Use request IDs and ledger reconciliation.
* UTC windows simplify financial reconciliation. Ledger reports are eventually
  consistent. Only the coordinator authorizes spend. Operations must monitor
  pending reservations, storage errors and pricing drift.

## Implementation details and limits

* **Compatibility boundary.** The external contract is OpenAI Chat Completions
  for text and modern function tools. Five adapters use compatible endpoints.
  Claude uses native Messages because [Anthropic describes its compatibility
  layer as intended for testing](https://platform.claude.com/docs/en/api/openai-sdk).
  Claude supports one choice here. Provider-specific generation options,
  legacy functions, strict schema guarantees and reasoning features vary.
  Only the supported Claude fields are mapped. Test provider/model pairs
  before depending on additional fields. Media, hosted web search, premium
  service tiers and unpriced extensions are outside this rate card.
* **No destructive pruning.** Keep the legacy handlers available for sync.
  Owen shares the Hono route and imports selected provider definitions.
  Native Google uses its OpenAI-compatible URL instead of Portkey's generateContent
  transform. [Vertex](https://docs.cloud.google.com/gemini/platform/models/start/openai)
  uses the global endpoint and needs externally refreshed OAuth. Moonshot
  uses the existing upstream route with the international base and transparent
  JSON/SSE forwarding. Its older upstream transform can lose tool metadata.
* **Trust.** A trusted backend supplies validated tags and criticality.
  Shared service authentication alone cannot establish individual tenant
  identity. Forwarding user-supplied tiers would let them claim higher caps.
  The dev exception requires `ENVIRONMENT=dev`, `ALLOW_DEV_PROVIDER=true`
  and a fixed loopback `DEV_CHAT_URL`. It still requires a priced model.
  No provider key is sent to that endpoint. Production disables the exception.
* **Accounting.** Admission and settlement use integer nanodollars with
  rates expressed to $0.001 per million tokens. Reserve uncached input plus
  maximum output. Reject bodies above 128 KiB or estimated input above 96,000.
  Output defaults to 1,024 and is limited to 32,768 per choice. The ceiling
  is a hard admission rule on the selected catalog. Tokenizer differences,
  implicit provider overhead and tariff changes can cause invoice variance.
  Record the full reported cost even on overrun and block further admission
  once exhausted. No hidden retry occurs on unknown transport outcomes.
* **Latency.** The immediate response quote uses a precomputed set of
  non-dominated peers. Exact JSON cost and remaining budget require settlement
  before returning JSON. This is a necessary exception to moving all pricing
  work off the request path. The five-way ledger comparison and D1 writes
  run in background work. SSE headers show the quote at admission. A stream
  with no usage settles at the reserved upper estimate. Estimated entries
  never contribute to recoverable savings.
* **Reports.** Group-level peak utilization is the highest observed ratio
  after settlement, including competing holds, across applicable windows.
  It can differ from today's headroom. Consult the live summary filters for
  current limits. Savings combine the best positive shift per measured
  request. They assume identical tokens, cached share and comparable tier.
  Evaluate accuracy, tool support, latency and data locality before migration.
* **State.** The per-tenant DO is the authorization authority. Each approved
  request stores a small tariff snapshot to survive a catalog change during
  a stream or outbox retry. The alarm treats a hold as abandoned after five
  minutes. Fetches time out at 180 seconds. Local budget state and overrides
  are intentionally ephemeral. A multi-isolate deployment must use the DO.
  Monthly D1 aggregation is suited to moderate volumes. At higher scale
  roll up daily receipts and retain raw data per the organization's policy.

## Rate card review

Rates are the pinned short-context USD reference in
[pricing_catalog.json](config/pricing_catalog.json). Review prices and model
access against the actual provider accounts before rollout. Increment the
catalog version for every tariff change. The two tiers describe relative
spend within a family. They do not certify equal model quality or latency.

| Family | Reference and assumption |
|---|---|
| OpenAI | [GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4) and [mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) use standard text rates |
| Anthropic | [Claude cache pricing](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) for Opus and Haiku. Explicit cache writes are outside the contract |
| Google | [Gemini rates](https://ai.google.dev/gemini-api/docs/pricing) for Carbon and Neon. Vertex uses the same reference tariff. Check contract differences |
| xAI | [Grok 4.7](https://docs.grok.com/developers/models/grok-4.7) and [4.3](https://docs.grok.com/developers/models/grok-4.3) use standard context rates |
| DeepSeek | [Peak prices](https://api-docs.deepseek.com/quick_start/pricing) throughout the day. This overstates off-peak invoices and avoids reliance on holiday schedules |
| Moonshot | [Kimi](https://platform.kimi.ai/) highspeed is the premium SKU. Standard K3.1 Pro is the cheaper option and may be slower. Additional cache-write charges are excluded |

## Upstream maintenance

The baseline had two type errors, duplicate imports, stale Jest paths,
outdated service signatures and a focused plugin test. Small fixes make the
offline tests exercise the current APIs. The inherited live gateway,
integration and plugin suites require external systems and are excluded from
the offline command. An exploratory run of the inherited default plugin suite
also exposed stale fixtures and external-service failures. Those plugins
are outside the Worker. CI runs the offline checks without provider secrets.
Upstream npm and Docker publishing workflows are gated to the original repo.
