import { mkdir, appendFile, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { gateway } from '../wonderwork/app';
import { mockEnv, mockTransport } from '../wonderwork/mock';
import { MemoryBudgetStore } from './budget';
import { aggregate, type Ledger } from './reports';
import { compare, type Row } from './pricing';
import type { Transport } from '../wonderwork/transport';

export const path = process.env.CHARTER_LEDGER ?? '.charter/ledger.jsonl';
export async function readRows(file: string) {
  try {
    return (await readFile(file, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Row);
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}
export function local(
  transport: Transport = mockTransport().send,
  file?: string,
  env = mockEnv()
) {
  const rows: Row[] = [];
  const pending = new Set<Promise<void>>();
  const errors: unknown[] = [];
  function defer(task: Promise<void>) {
    pending.add(task);
    task
      .catch((e) => {
        errors.push(e);
        console.error('Local accounting failed', e);
      })
      .finally(() => pending.delete(task));
  }
  async function drain() {
    while (pending.size) await Promise.allSettled([...pending]);
    if (errors.length) throw errors[0];
  }
  let writes = Promise.resolve();
  const store = new MemoryBudgetStore(async (receipt) => {
    const row = compare(receipt);
    rows.push(row);
    if (file) {
      writes = writes.then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, JSON.stringify(row) + '\n');
      });
      await writes;
    }
  }, defer);
  const ledger: Ledger = {
    async groups(month) {
      return aggregate(
        (file ? await readRows(file) : rows).filter((r) =>
          r.at.startsWith(month)
        )
      );
    },
    async health() {
      if (errors.length) throw errors[0];
    },
  };
  return {
    app: gateway({ store, ledger, env, transport, defer }),
    store,
    rows,
    drain,
    env,
  };
}
