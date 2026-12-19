import {
  amount,
  usd,
  price,
  policies,
  models,
  byId,
  version,
  type Tags,
  type Usage,
  type Receipt,
} from './pricing';
import type { Override } from './validation';

export interface KV {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}
type Bucket = { spent: number; held: number };
type Hold = {
  version: string;
  rates: Receipt['rates'];
  tags: Tags;
  at: string;
  reserved: number;
  model: string;
  requested: string;
  attempts: number;
  estimate: Usage;
};
type Reserve = {
  op: 'reserve';
  tags: Tags;
  model: string;
  requested: string;
  estimate: Usage;
  attempts: number;
  id: string;
};
type Settle = {
  op: 'settle';
  id: string;
  source: Receipt['source'] | 'release';
  usage?: Usage;
};
export type Command =
  | Reserve
  | Settle
  | { op: 'override'; patch: Override }
  | { op: 'health' }
  | { op: 'snapshot'; tags: Tags };
export type Result =
  | {
      ok: true;
      remaining?: number;
      model?: string;
      reserved?: number;
      utilization?: number;
      limits?: ReturnType<typeof limits>;
      override?: Override;
      pending?: number;
    }
  | { ok: false; code: string; details: Record<string, unknown> };
export interface BudgetStore {
  run(tenant: string, command: Command): Promise<Result>;
}

function limits(db: KV, tags: Tags, at: string) {
  const { tier, center } = tags;
  const date = new Date(at);
  const org = { ...policies[tier], ...db.get<Override>('policy') };
  const dept = db.get<Override>('policy:' + center);
  const windows = [
    {
      period: 'day',
      value: at.slice(0, 10),
      tenant: org.dailyUsd,
      center: dept?.dailyUsd,
      reset: new Date(
        Date.UTC(
          date.getUTCFullYear(),
          date.getUTCMonth(),
          date.getUTCDate() + 1
        )
      ).toISOString(),
    },
    {
      period: 'month',
      value: at.slice(0, 7),
      tenant: org.monthlyUsd,
      center: dept?.monthlyUsd,
      reset: new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
      ).toISOString(),
    },
  ];
  return windows.flatMap((w) =>
    (['tenant', 'center'] as const).map((scope) => {
      const key =
        'period:' + w.value + ':' + (scope === 'tenant' ? '*' : center);
      const { spent, held } = db.get<Bucket>(key) ?? { spent: 0, held: 0 };
      const cap = amount(w[scope] ?? w.tenant);
      return { scope, period: w.period, reset: w.reset, key, spent, held, cap };
    })
  );
}
function status(b: ReturnType<typeof limits>) {
  return {
    remaining: Math.max(0, Math.min(...b.map((x) => x.cap - x.spent - x.held))),
    utilization: Math.max(
      ...b.map((x) => (x.cap ? (x.spent + x.held) / x.cap : 1))
    ),
  };
}

// One synchronous transaction. DO storage.transactionSync and the local event
// loop both prevent an await between the headroom check and the debits.
export function transition(db: KV, cmd: Command, now = new Date()): Result {
  if (cmd.op === 'health')
    return { ok: true, pending: db.get<number>('pending') ?? 0 };
  if (cmd.op === 'override') {
    const key = cmd.patch.costCenter
      ? 'policy:' + cmd.patch.costCenter
      : 'policy';
    const override = { ...db.get<Override>(key), ...cmd.patch };
    db.set(key, override);
    return { ok: true, override };
  }
  const at = now.toISOString();
  if (cmd.op === 'snapshot') {
    const b = limits(db, cmd.tags, at);
    return { ok: true, ...status(b), limits: b };
  }
  const key = 'hold:' + cmd.id;
  const hold = db.get<Hold>(key);
  const pending = db.get<number>('pending') ?? 0;
  if (cmd.op === 'settle') {
    if (!hold) return { ok: true };
    const b = limits(db, hold.tags, hold.at);
    const u = cmd.usage ?? hold.estimate;
    const m = hold.rates.find((p) => p.id === hold.model)!;
    const cost = cmd.source === 'release' ? 0 : price(m, u);
    for (const x of b) {
      x.held -= hold.reserved;
      x.spent += cost;
      db.set(x.key, { spent: x.spent, held: x.held });
    }
    db.delete(key);
    db.set('pending', pending - 1);
    const summary = status(b);
    if (cmd.source !== 'release') {
      const { tags, estimate: _, ...base } = hold;
      const receipt: Receipt = {
        ...tags,
        ...base,
        ...u,
        ...summary,
        id: cmd.id,
        cost,
        source: cmd.source,
        family: m.family,
      };
      db.set('out:' + cmd.id, receipt);
    }
    return { ok: true, ...summary };
  }
  if (hold || db.get('out:' + cmd.id))
    return { ok: false, code: 'DUPLICATE_REQUEST', details: {} };
  const { tags, estimate, requested, attempts } = cmd;
  const b = limits(db, tags, at);
  const rpm = db.get<Override>('policy')?.rpm ?? policies[tags.tier].rpm;
  const minute = at.slice(0, 16);
  const rate = db.get<{ minute: string; count: number }>('rate');
  const count = rate?.minute === minute ? rate.count : 0;
  if (attempts === 1 && count >= rpm)
    return {
      ok: false,
      code: 'RATE_LIMIT',
      details: {
        rpm,
        resetAt: new Date(
          Math.floor(+now / 60000) * 60000 + 60000
        ).toISOString(),
      },
    };
  let m = byId(cmd.model)!;
  if (
    tags.mode === 'budget-guard' &&
    !tags.critical &&
    m.tier === 'flagship' &&
    status(b).utilization >= 0.8
  )
    m = models.find((x) => x.family === m.family && x.tier === 'fast')!;
  const reserved = price(m, estimate);
  for (const x of b) {
    if (x.spent + x.held + reserved > x.cap)
      return {
        ok: false,
        code: 'BUDGET_EXCEEDED',
        details: {
          tenant: tags.tenant,
          costCenter: tags.center,
          scope: x.scope,
          period: x.period,
          resetAt: x.reset,
          spentUsd: usd(x.spent),
          reservedUsd: usd(x.held),
          capUsd: usd(x.cap),
          requiredUsd: usd(reserved),
          remainingUsd: usd(status(b).remaining),
        },
      };
  }
  if (attempts === 1) db.set('rate', { minute, count: count + 1 });
  for (const x of b) {
    x.held += reserved;
    db.set(x.key, { spent: x.spent, held: x.held });
  }
  db.set(key, {
    version,
    rates: models.filter((p) => p.tier === m.tier),
    tags,
    at,
    reserved,
    model: m.id,
    requested,
    estimate,
    attempts,
  } satisfies Hold);
  db.set('pending', pending + 1);
  return { ok: true, ...status(b), model: m.id, reserved };
}

class LocalKV extends Map<string, unknown> {
  get<T>(k: string) {
    return super.get(k) as T | undefined;
  }
}
export class MemoryBudgetStore implements BudgetStore {
  private tenants = new Map<string, LocalKV>();
  constructor(
    private deliver: (r: Receipt) => Promise<void>,
    private defer: (task: Promise<void>) => void,
    private clock = () => new Date()
  ) {}
  async run(tenant: string, command: Command) {
    const db = this.tenants.get(tenant) ?? new LocalKV();
    this.tenants.set(tenant, db);
    const result = transition(db, command, this.clock());
    if (
      command.op === 'settle' &&
      result.ok &&
      result.remaining !== undefined
    ) {
      const key = 'out:' + command.id;
      const receipt = db.get<Receipt>(key);
      if (receipt)
        this.defer(
          Promise.resolve()
            .then(() => this.deliver(receipt))
            .then(() => {
              db.delete(key);
            })
        );
    }
    return result;
  }
}
