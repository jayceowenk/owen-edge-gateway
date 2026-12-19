import type { Chat } from '../charter/validation';
import { Events } from './stream';
import { PolicyError } from './registry';

type Block = Record<string, any>;
const text = (value: any) =>
  Array.isArray(value) ? value.map((v) => v.text).join('\n') : value ?? '';
export function messages(data: Chat, model: string, limit: number) {
  if ((data.n ?? 1) > 1)
    throw new PolicyError(400, 'CLAUDE_REQUIRES_SINGLE_CHOICE');
  const system: string[] = [];
  const messages: Block[] = [];
  for (const msg of data.messages as Block[]) {
    if (msg.role === 'developer' || msg.role === 'system') {
      system.push(text(msg.content));
      continue;
    }
    if (msg.role === 'tool') {
      const result = {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id,
        content: text(msg.content),
      };
      const last = messages.at(-1);
      if (last?.content?.[0]?.type === 'tool_result') last.content.push(result);
      else messages.push({ role: 'user', content: [result] });
      continue;
    }
    const content: Block[] = [];
    if (text(msg.content))
      content.push({ type: 'text', text: text(msg.content) });
    for (const t of msg.tool_calls ?? []) {
      try {
        content.push({
          type: 'tool_use',
          id: t.id,
          name: t.function.name,
          input: JSON.parse(t.function.arguments),
        });
      } catch {
        throw new PolicyError(400, 'INVALID_TOOL_ARGUMENTS');
      }
    }
    messages.push({ role: msg.role, content });
  }
  const choice = data.tool_choice as any;
  const tools = data.tools?.map(({ function: f }) => ({
    name: f.name,
    description: f.description,
    input_schema: f.parameters ?? { type: 'object', properties: {} },
  }));
  const tool_choice = tools
    ? {
        ...(choice?.function
          ? { type: 'tool', name: choice.function.name }
          : { type: choice === 'required' ? 'any' : choice ?? 'auto' }),
        disable_parallel_tool_use: data.parallel_tool_calls === false,
      }
    : undefined;
  return {
    model,
    system: system.join('\n') || undefined,
    messages,
    tools,
    tool_choice,
    stream: data.stream,
    max_tokens: limit,
    stop_sequences:
      typeof data.stop === 'string' ? [data.stop] : data.stop ?? undefined,
    temperature: data.temperature,
    top_p: data.top_p,
  };
}
function tokens(u: Block) {
  const cached = u.cache_read_input_tokens ?? 0;
  const prompt = u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: u.output_tokens,
    total_tokens: prompt + u.output_tokens,
    prompt_tokens_details: { cached_tokens: cached },
  };
}
const reason = (s: string) =>
  s === 'tool_use' ? 'tool_calls' : s === 'max_tokens' ? 'length' : 'stop';
const tool = (b: Block, args: string) => ({
  id: b.id,
  type: 'function',
  function: { name: b.name, arguments: args },
});
export function completion(raw: Block) {
  const calls = raw.content
    .filter((b: Block) => b.type === 'tool_use')
    .map((b: Block) => tool(b, JSON.stringify(b.input)));
  const content = raw.content
    .filter((b: Block) => b.type === 'text')
    .map((b: Block) => b.text)
    .join('');
  return {
    id: raw.id,
    created: Math.floor(Date.now() / 1000),
    object: 'chat.completion',
    model: raw.model,
    usage: tokens(raw.usage),
    choices: [
      {
        index: 0,
        finish_reason: reason(raw.stop_reason),
        message: {
          role: 'assistant',
          content: content || null,
          tool_calls: calls.length ? calls : undefined,
        },
      },
    ],
  };
}
export function claudeStream(body: ReadableStream<Uint8Array>) {
  const encoder = new TextEncoder();
  let id = '',
    model = '',
    u: Block = {},
    index = -1;
  const created = Math.floor(Date.now() / 1000);
  let controller: TransformStreamDefaultController<Uint8Array>;
  const send = (v: unknown) =>
    controller.enqueue(
      encoder.encode(
        'data: ' + (v === '[DONE]' ? v : JSON.stringify(v)) + '\n\n'
      )
    );
  const chunk = (delta: Block, finish_reason: string | null = null) =>
    send({
      id,
      model,
      created,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    });
  const events = new Events((data) => {
    const e = JSON.parse(data);
    switch (e.type) {
      case 'message_start':
        id = e.message.id;
        model = e.message.model;
        u = e.message.usage;
        chunk({ role: 'assistant', content: '' });
        break;
      case 'content_block_start':
        if (e.content_block.type === 'tool_use')
          chunk({
            tool_calls: [{ index: ++index, ...tool(e.content_block, '') }],
          });
        break;
      case 'content_block_delta':
        if (e.delta.type === 'text_delta') chunk({ content: e.delta.text });
        if (e.delta.type === 'input_json_delta')
          chunk({
            tool_calls: [
              { index, function: { arguments: e.delta.partial_json } },
            ],
          });
        if (e.delta.type === 'thinking_delta')
          chunk({ reasoning_content: e.delta.thinking });
        break;
      case 'message_delta':
        u = { ...u, ...e.usage };
        chunk({}, reason(e.delta.stop_reason));
        break;
      case 'message_stop':
        send({
          id,
          model,
          created,
          object: 'chat.completion.chunk',
          choices: [],
          usage: tokens(u),
        });
        send('[DONE]');
        break;
      case 'error':
        throw new Error('Claude stream failed');
    }
  });
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        controller = c;
      },
      transform(bytes) {
        events.feed(bytes);
      },
      flush() {
        events.feed();
      },
    })
  );
}
