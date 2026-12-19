import { usage, type Usage } from '../charter/pricing';

// Bound retained state by one event. Never tee the body to a second consumer.
export class Events {
  private decoder = new TextDecoder();
  private tail = '';
  private data = '';
  constructor(private visit: (event: string) => void) {}
  feed(bytes?: Uint8Array) {
    const lines = (
      this.tail + this.decoder.decode(bytes, { stream: !!bytes })
    ).split(/\r?\n/);
    this.tail = bytes ? lines.pop()! : '';
    if (!bytes) lines.push('');
    if (this.tail.length > 262144) throw new Error('Oversized SSE line');
    for (const line of lines) {
      if (line === '') {
        if (this.data) this.visit(this.data.trim());
        this.data = '';
      } else if (line.startsWith('data:')) {
        this.data += line.slice(5).trimStart() + '\n';
        if (this.data.length > 262144) throw new Error('Oversized SSE event');
      }
    }
  }
}
export function tap(
  body: ReadableStream<Uint8Array>,
  finish: (u: Usage | undefined, interrupted: boolean) => void
) {
  const reader = body.getReader();
  let measured: Usage | undefined,
    complete = false,
    closed = false;
  const events = new Events((data) => {
    if (data === '[DONE]') {
      complete = true;
      return;
    }
    try {
      const chunk = JSON.parse(data);
      measured = usage(chunk.usage) ?? measured;
    } catch {
      /* Vendor keepalives do not affect the wire. */
    }
  });
  function end(interrupted: boolean) {
    if (closed) return;
    closed = true;
    finish(measured, interrupted);
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          events.feed();
          end(!complete && !measured);
          controller.close();
        } else {
          events.feed(value);
          controller.enqueue(value);
        }
      } catch (error) {
        end(true);
        controller.error(error);
        await reader.cancel(error).catch(() => {});
      }
    },
    async cancel(reason) {
      end(true);
      await reader.cancel(reason);
    },
  });
}
