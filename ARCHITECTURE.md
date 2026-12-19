# Owen edge gateway

## Audit before implementation

Base 669825cb of Portkey-AI/gateway uses Hono in src/index.ts. Compression,
pretty JSON, Node logging, hooks, optional cache and requestValidator surround
POST /v1/chat/completions. chatCompletionsHandler constructs routing config
from headers and calls tryTargetsRecursively. handlerUtils, responseHandlers
and streamHandler coordinate provider transforms, retries and streaming.
The wildcard proxy, prompts route, models handler, native messages and
realtime routes would all need separate policy boundaries in a general proxy.
src/providers/index.ts imports the broad registry. Moonshot is present, but its
chat transform projects away tool calls and indexes choices[0] even on
usage-only frames. Wrangler points to src/index.ts with no state bindings.
Jest/ts-jest cover tests/unit, plugin tests and live credential suites.
The package has separate gateway and plugin commands and no default test.

## Deployment boundary

Use a dedicated Hono composition root for the Worker and local server.
Share Portkey's chat route registration and selected provider API definitions.
Keep upstream handlers available for maintenance. Only mount governed routes
in the Owen build. Never fall through to the general proxy or load user-defined
targets, cache hooks or host overrides. Separate admin and inference credentials.

```text
Owen ingress (trusted attribution)       Charter operator
        | bearer + headers                  | separate bearer
        v                                   v
Hono chat route                         /charter/v1/*
  | attribution, allowlist, tariff          | health / overrides / reports
  v                                         |
TenantBudgetDO keyed by tenant <------------+
  | atomic UTC day + month + center reservation, RPM
  v
WonderWork -> fixed provider endpoint -> OpenAI JSON or SSE
  | retry only pre-stream on explicit transient rejection
  v
usage -> idempotent settlement -> durable outbox -> D1
  |                                 waitUntil + alarm retry
  +-> response / end of stream       -> grouped reports
```

## Invariants

* An authenticated service sets tenant, tier and cost center after validating
  the end user. Never give an end user the service secret. Bind tiers at
  ingress. The gateway validates syntax and applies tier policy again.
* Choose candidates from a versioned price list. Enforce the output ceiling
  on the actual wire request. Hold estimated input plus maximum output in
  integer units before each dispatch. Include outstanding holds in admission.
  Keep each receipt in the original UTC periods through midnight.
* Each fallback must obtain its own reservation. Never retry a partial stream.
  A failed or disconnected request with ambiguous usage is accounted
  conservatively. Missing measurements must be visible to finance.
* Preserve tools, tool_choice, tool_calls, reasoning fields and usage-only
  frames through compatible endpoints or native Claude translation. Observe bytes with one reader,
  incremental UTF-8 decoding, bounded event state and backpressure.
* Headers are immutable after first byte. Mark SSE amounts as reservations.
  JSON can expose measured cost. Background work prices five peers with
  identical token counts and cache mix. Reports use unique request IDs,
  omit prompts and credentials and separate estimates from measurements.
* Local development uses the same accounting transitions against memory and
  a JSONL ledger. CI injects a deterministic fetch implementation. Workers
  use tenant-scoped persistent storage and D1. No global in-memory production
  fallback is safe across isolates.

## Implemented lifecycle

`src/wonderwork/worker.ts` creates a Hono application per binding environment.
`src/index.ts` and the Worker use `mountChat` in `src/wonderwork/chatRoute.ts`.
Only the Worker and the loopback test server compose `gateway`. The Worker
never imports the broad provider index. The only runtime imports from
Portkey providers are the six API definitions. This allows upstream model
files to remain intact. Node-only ledger, CLI and mock code are outside
the Worker dependency graph.

1. `app.ts` verifies the service bearer before any model dispatch. The
   attribution validator rejects missing dimensions and unknown tiers.
   Admin handlers authenticate separately. They have no provider access.
2. `registry.ts` checks canonical families and aliases and verifies catalog
   cardinality. `validation.ts` rejects unpriced parameters and ambiguous
   ceilings. The serialized UTF-8 request size plus 64 and 16 per message
   or tool estimates input. Output reserves the enforced limit times `n`.
3. `budget.ts` uses one synchronous state transition over local memory or
   tenant SQLite, including rate count, threshold selection and four holds.
   Tariffs and the five peer prices are pinned on admission. Current-period
   tenant and center caps remain independently editable. Changing a limit
   cannot retract work already admitted.
4. `transport.ts` builds credentials and endpoints server-side. Five families
   use OpenAI chat envelopes. `claude.ts` converts native Anthropic Messages,
   system prompts, tool choices, tool results, incremental JSON arguments
   and cumulative usage. Vertex uses a global Google project endpoint with
   the Google publisher prefix. Kimi uses Moonshot's international host.
5. `stream.ts` observes incoming bytes without a second reader. A streaming
   decoder handles split UTF-8, CRLF and multiline data. Event state is
   limited to 262,144 characters. Downstream cancellation propagates to the
   source. A completion promise is registered with `executionCtx.waitUntil`
   before returning the stream. No fallback occurs after streaming starts.
6. JSON waits for atomic settlement so remaining headroom is accurate.
   Explicit upstream rejections release the hold. Ambiguous transport
   failures and absent usage retain a conservative charge. An alarm turns
   abandoned reservations older than five minutes into interrupted charges.
   Failed finalization cannot create fresh headroom.
7. `durable.ts` commits a pending receipt with the balance change.
   `state.waitUntil` computes all deltas and inserts the receipt in D1.
   An alarm retries batches of 32, using the primary key for deduplication.
   A lost acknowledgement is safe. Expired buckets with no open holds
   are pruned. Monitor outbox failures and age during a D1 outage.
8. `reports.ts` aggregates by UTC month in D1. JSONL uses the same dimensions.
   The admin summary can read live tenant and center windows from the DO.
   A peer is eligible for savings only on measured traffic. Deltas are
   actual minus alternative. Negative deltas remain in the receipt.
   Reports group by the cheapest alternative per request. Summing several
   alternative deltas for one request would overstate savings.

## Operations and failure checks

Index receipts by request ID in D1. For a finance investigation use a
parameterized query such as `SELECT payload FROM receipts WHERE id = ?`.
Payload amounts use nanodollars. The API and CLI convert to dollars. Receipts
include dimensions, routing mode, original and final models, source, cache
tokens, utilization, amounts and five peers. They exclude prompts and keys.
The operator owns retention and access control on both D1 and JSONL.

For an unhealthy ledger, restore the D1 binding or migration and let the
tenant alarms replay the outbox. Never zero the coordinator to repair a
report. For a provider outage, remove its configured key from the candidate
pool or pin approved traffic to another family. Investigate nonzero overruns,
missing usage and estimate volume before reconciling a vendor invoice.
