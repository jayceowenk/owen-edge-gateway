import { z } from 'zod';
import { PolicyError } from '../wonderwork/registry';
import { amount, type Tags } from './pricing';
export const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
export const tier = z.enum(['commerce', 'business', 'growth', 'enterprise']);
const attribution = z.object({
  tenant: name,
  tier,
  center: name,
  agent: name.optional(),
  mode: z.enum(['strict', 'lowest-cost', 'balanced-frontier', 'budget-guard']),
  critical: z.enum(['true', 'false']).optional(),
});
export function parse<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown
): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new PolicyError(400, 'INVALID_REQUEST', {
      fields: result.error.issues.map((i) => i.path.join('.')),
    });
  return result.data;
}
export function identify(headers: Headers): Tags {
  const get = (n: string) => headers.get('x-owen-' + n) ?? undefined;
  const x = parse(attribution, {
    tenant: get('tenant'),
    tier: get('tier'),
    center: get('cost-center'),
    agent: get('agent-id'),
    mode: get('routing-mode'),
    critical: get('critical'),
  });
  return { ...x, critical: x.critical === 'true' };
}
const money = z
  .number()
  .finite()
  .min(0)
  .max(1000000)
  .refine((n) => amount(n) / 1e9 === n);
export const overrideSchema = z
  .object({
    tenant: name,
    costCenter: name.optional(),
    dailyUsd: money.optional(),
    monthlyUsd: money.optional(),
    rpm: z.number().int().positive().max(100000).optional(),
  })
  .strict()
  .refine(
    (x) =>
      (x.dailyUsd !== undefined ||
        x.monthlyUsd !== undefined ||
        x.rpm !== undefined) &&
      !(x.costCenter && x.rpm)
  );
export type Override = z.infer<typeof overrideSchema>;
const tokens = z.number().int().min(1).max(32768);
const message = z
  .object({
    role: z.enum([
      'user',
      'assistant',
      'tool',
      'function',
      'developer',
      'system',
    ]),
    content: z
      .union([
        z.string(),
        z.null(),
        z.array(
          z.object({ type: z.literal('text'), text: z.string() }).strict()
        ),
      ])
      .optional(),
  })
  .passthrough();
const chat = z
  .object({
    model: z.string().min(1),
    messages: z.array(message).min(1).max(1024),
    stream: z.boolean().optional(),
    max_tokens: tokens.optional(),
    max_completion_tokens: tokens.optional(),
    n: z.number().int().min(1).max(8).optional(),
    tools: z
      .array(
        z
          .object({
            type: z.literal('function'),
            function: z.object({ name: z.string() }).passthrough(),
          })
          .strict()
      )
      .optional(),
    stream_options: z
      .object({
        include_usage: z.boolean().optional(),
        include_obfuscation: z.boolean().optional(),
      })
      .optional(),
    service_tier: z.literal('default').optional(),
  })
  .passthrough();
const fields = new Set(
  'model messages stream stream_options max_tokens max_completion_tokens n tools tool_choice parallel_tool_calls functions function_call frequency_penalty presence_penalty logit_bias logprobs top_logprobs response_format seed stop temperature top_p user reasoning_effort verbosity metadata store service_tier safety_identifier prompt_cache_key'.split(
    ' '
  )
);
export function validate(body: unknown) {
  const data = parse(chat, body);
  if (data.max_tokens !== undefined && data.max_completion_tokens !== undefined)
    throw new PolicyError(400, 'CONFLICTING_TOKEN_LIMITS');
  // Refuse unpriced modalities and provider-specific billing overrides.
  for (const k of Object.keys(data))
    if (!fields.has(k))
      throw new PolicyError(400, 'UNPRICED_PARAMETER', { parameter: k });
  if (data.messages.some((m) => 'audio' in m || 'cache_control' in m))
    throw new PolicyError(400, 'UNPRICED_MESSAGE');
  const limit = data.max_completion_tokens ?? data.max_tokens ?? 1024;
  const input =
    new TextEncoder().encode(JSON.stringify(data)).length +
    64 +
    16 * (data.messages.length + (data.tools?.length ?? 0));
  if (input > 96000) throw new PolicyError(413, 'SHORT_CONTEXT_LIMIT');
  return {
    data,
    limit,
    estimate: { input, output: limit * (data.n ?? 1), cached: 0 },
  };
}
export type Chat = ReturnType<typeof validate>['data'];
