import type { Transport, Env } from './transport';
import { byId } from '../charter/pricing';
export function mockEnv(): Env {
  return {
    ENVIRONMENT: 'dev',
    OWEN_GATEWAY_TOKEN: 'local-inference',
    CHARTER_ADMIN_TOKEN: 'local-admin',
    OPENAI_API_KEY: 'mock-1',
    ANTHROPIC_API_KEY: 'mock-2',
    GOOGLE_API_KEY: 'mock-3',
    XAI_API_KEY: 'mock-4',
    DEEPSEEK_API_KEY: 'mock-5',
    MOONSHOT_API_KEY: 'mock-6',
    VERTEX_PROJECT: 'mock-vertex',
    VERTEX_ACCESS_TOKEN: 'mock-v',
  };
}
export const mockUsage = {
  prompt_tokens: 80,
  completion_tokens: 12,
  total_tokens: 92,
  prompt_tokens_details: { cached_tokens: 20 },
};
export function mockTransport(failures: number[] = [], omitUsage = false) {
  const calls: { url: string; body: any; headers: Headers }[] = [];
  const send: Transport = async (url, init) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, headers: new Headers(init.headers) });
    const status = failures.shift() ?? 200;
    if (status !== 200)
      return Response.json(
        { error: { message: 'mock rejection' } },
        { status }
      );
    const model = body.model.replace(/^google\//, '');
    const m = byId(model);
    if (!m) throw new Error('Unexpected mock model');
    const native = url.endsWith('/messages');
    const name = native
      ? body.tools?.[0]?.name
      : body.tools?.[0]?.function?.name;
    const args = '{"period":"Q4"}';
    const content = 'Forecast ready ✓';
    const id = 'chatcmpl-mock';
    const answer = name
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call1',
              type: 'function',
              function: { name, arguments: args },
            },
          ],
        }
      : { role: 'assistant', content };
    const finish_reason = name ? 'tool_calls' : 'stop';
    const usage = omitUsage ? undefined : mockUsage;
    const base = { id, model, created: 1700000000 };
    const first = {
      input_tokens: 60,
      cache_read_input_tokens: 20,
      output_tokens: 0,
    };
    const stop_reason = name ? 'tool_use' : 'end_turn';
    if (!body.stream) {
      if (native)
        return Response.json({
          id,
          model,
          stop_reason,
          content: [
            name
              ? { type: 'tool_use', id: 'call1', name, input: JSON.parse(args) }
              : { type: 'text', text: content },
          ],
          usage: { ...first, output_tokens: 12 },
        });
      return Response.json({
        ...base,
        object: 'chat.completion',
        usage,
        choices: [{ index: 0, message: answer, finish_reason }],
      });
    }
    const chunk = { ...base, object: 'chat.completion.chunk' };
    const frames: any[] = native
      ? [
          { type: 'message_start', message: { id, model, usage: first } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: name
              ? { type: 'tool_use', id: 'call1', name, input: {} }
              : { type: 'text', text: '' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: name
              ? { type: 'input_json_delta', partial_json: args }
              : { type: 'text_delta', text: content },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason },
            usage: { output_tokens: 12 },
          },
          { type: 'message_stop' },
        ]
      : [
          {
            ...chunk,
            choices: [
              {
                index: 0,
                delta: name
                  ? {
                      ...answer,
                      tool_calls: [{ index: 0, ...answer.tool_calls![0] }],
                    }
                  : answer,
                finish_reason: null,
              },
            ],
          },
          { ...chunk, choices: [{ index: 0, delta: {}, finish_reason }] },
          ...(usage ? [{ ...chunk, choices: [], usage }] : []),
        ];
    const bytes = new TextEncoder().encode(
      frames
        .map(
          (f) =>
            (native ? 'event: ' + f.type + '\r\n' : '') +
            'data: ' +
            JSON.stringify(f) +
            '\r\n\r\n'
        )
        .join('') + (native ? '' : 'data: [DONE]\r\n\r\n')
    );
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (offset >= bytes.length) {
            c.close();
            return;
          }
          c.enqueue(bytes.slice(offset, offset + 17));
          offset += 17;
        },
      }),
      { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }
    );
  };
  return { send, calls, failures };
}
