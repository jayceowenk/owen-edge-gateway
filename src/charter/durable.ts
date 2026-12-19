import {
  transition,
  type BudgetStore,
  type Command,
  type Result,
  type KV,
} from './budget';
import { compare, type Receipt } from './pricing';

export class DurableBudgetStore implements BudgetStore {
  constructor(private ns: DurableObjectNamespace) {}
  async run(tenant: string, command: Command): Promise<Result> {
    const stub = this.ns.get(this.ns.idFromName(tenant));
    const response = await stub.fetch('https://budget.internal/', {
      method: 'POST',
      body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error('Budget store unavailable');
    return response.json<Result>();
  }
}

export class TenantBudgetDO {
  private kv: KV;
  constructor(
    private state: DurableObjectState,
    private env: { LEDGER: D1Database }
  ) {
    const sql = state.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS budget(k TEXT PRIMARY KEY, v TEXT NOT NULL)'
    );
    this.kv = {
      get<T>(key: string) {
        const row = sql
          .exec('SELECT v FROM budget WHERE k=?', key)
          .toArray()[0];
        return row ? (JSON.parse(String(row.v)) as T) : undefined;
      },
      set(key, value) {
        sql.exec(
          'INSERT OR REPLACE INTO budget VALUES(?,?)',
          key,
          JSON.stringify(value)
        );
      },
      delete(key) {
        sql.exec('DELETE FROM budget WHERE k=?', key);
      },
    };
  }
  async fetch(request: Request) {
    const command = await request.json<Command>();
    const storage = this.state.storage;
    // Arm recovery before admitting a new hold. An alarm can race delivery safely.
    if (command.op === 'reserve' && (await storage.getAlarm()) === null)
      await storage.setAlarm(Date.now() + 30000);
    const result = storage.transactionSync(() => transition(this.kv, command));
    if (command.op === 'settle' && command.source !== 'release')
      this.state.waitUntil(
        Promise.resolve().then(() => this.flush('out:' + command.id))
      );
    return Response.json(result);
  }
  private async flush(key: string) {
    const receipt = this.kv.get<Receipt>(key);
    if (!receipt) return;
    const row = compare(receipt);
    await this.env.LEDGER.prepare(
      'INSERT INTO receipts(id,at,payload) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING'
    )
      .bind(row.id, row.at, JSON.stringify(row))
      .run();
    this.kv.delete(key);
  }
  async alarm() {
    const storage = this.state.storage;
    // Worker termination can prevent the stream callback. After the 180 s
    // upstream deadline and a grace period, book an interrupted estimate.
    const expired = storage.sql
      .exec(
        "SELECT k FROM budget WHERE k GLOB 'hold:*' AND json_extract(v,'$.at')<? LIMIT 32",
        new Date(Date.now() - 300000).toISOString()
      )
      .toArray();
    for (const item of expired)
      storage.transactionSync(() =>
        transition(this.kv, {
          op: 'settle',
          source: 'interrupted',
          id: String(item.k).slice(5),
        })
      );
    const rows = storage.sql
      .exec("SELECT k FROM budget WHERE k GLOB 'out:*' LIMIT 32")
      .toArray();
    if (rows.length || this.kv.get<number>('pending')) {
      await storage.setAlarm(Date.now() + 30000);
      await Promise.all(rows.map((row) => this.flush(String(row.k))));
    }
    // Only expired buckets without outstanding reservations may be removed.
    const before = new Date(Date.now() - 62 * 86400000)
      .toISOString()
      .slice(0, 7);
    storage.sql.exec(
      "DELETE FROM budget WHERE k GLOB 'period:*' AND k<? AND json_extract(v,'$.held')=0",
      'period:' + before
    );
  }
}
