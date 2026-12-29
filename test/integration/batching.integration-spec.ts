import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { runMigrations } from '../../src/adapters/postgres/migrator.js';
import {
  toTransaction,
  withTransaction,
} from '../../src/adapters/postgres/transaction.js';
import { type Id, idToUuid, newId } from '../../src/core/id.js';
import { PostgresAccessStore } from '../../src/features/access/adapters/postgres/access-store.js';
import { CreateApp } from '../../src/features/access/use-cases/create-app.use-case.js';
import { PostgresPendingDeliveryStore } from '../../src/features/delivery/adapters/postgres/pending-delivery-store.js';
import { PostgresEndpointContracts } from '../../src/features/endpoints/adapters/postgres/endpoint-contracts.js';
import { PostgresEndpointStore } from '../../src/features/endpoints/adapters/postgres/endpoint-store.js';
import { PostgresEventContracts } from '../../src/features/ingestion/adapters/postgres/event-contracts.js';
import { PostgresEventStore } from '../../src/features/ingestion/adapters/postgres/event-store.js';
import { systemClock } from '../../src/platform/clock.js';
import { createLogger } from '../../src/platform/logger.js';
import { buildEndpoint } from '../contract/endpoint-store.contract.js';
import { buildClaim, buildEvent } from '../contract/event-store.contract.js';
import { createTestDatabase } from './postgres-test-db.js';

/** Giờ dùng chung cho mọi ca. */
const NOW = new Date('2026-12-26T10:00:00Z');

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: pg.Pool;
let appId: Id<'app'>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = new pg.Pool({ connectionString: db.url, max: 20 });
  await runMigrations(pool, createLogger({ mode: 'test', level: 'silent' }));
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

beforeEach(async () => {
  await pool.query('TRUNCATE apps CASCADE');
  ({ appId } = await new CreateApp(
    new PostgresAccessStore(pool),
    systemClock,
  ).execute({ name: 'ShopX' }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Đếm dòng của `table`. */
async function countRows(
  table: 'events' | 'outbox' | 'idempotency_keys' | 'deliveries',
): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return rows[0]!.n;
}

/** Kết quả của từng lời gọi: giá trị, hoặc `'error'` nếu bị từ chối. */
async function settle<T>(calls: Promise<T>[]): Promise<(T | 'error')[]> {
  const results = await Promise.allSettled(calls);
  return results.map((r) => (r.status === 'fulfilled' ? r.value : 'error'));
}

describe('batched event intake (D-32)', () => {
  it('writes 200 simultaneous events with two statements', async () => {
    const store = new PostgresEventStore(pool);
    const query = vi.spyOn(pool, 'query');
    const outcomes = await Promise.all(
      Array.from({ length: 200 }, () =>
        store.ingest({ event: buildEvent(appId), idempotency: null }),
      ),
    );
    // Mỗi câu tối đa 125 dòng.
    expect(query).toHaveBeenCalledTimes(2);
    expect(new Set(outcomes.map((o) => o.status))).toEqual(
      new Set(['created']),
    );
    expect(await countRows('events')).toBe(200);
    expect(await countRows('outbox')).toBe(200);
  });

  it('one event the database refuses fails alone, the others are saved with their outbox row', async () => {
    const store = new PostgresEventStore(pool);
    const unknownApp = newId('app', NOW.getTime());
    const calls = Array.from({ length: 30 }, (_, i) =>
      store.ingest({
        event: buildEvent(i === 11 ? unknownApp : appId),
        idempotency: buildClaim(`key-${i}`, 'hash', NOW),
      }),
    );
    const outcomes = await settle(calls);
    expect(outcomes.filter((o) => o === 'error')).toHaveLength(1);
    expect(outcomes[11]).toBe('error');
    expect(await countRows('events')).toBe(29);
    expect(await countRows('outbox')).toBe(29);
    expect(await countRows('idempotency_keys')).toBe(29);
  });

  it('sorts out one key sent several times in the same batch (ING-03)', async () => {
    const store = new PostgresEventStore(pool);
    const first = buildEvent(appId, { createdAt: NOW });
    const send = (hash: string, event = buildEvent(appId)) =>
      store.ingest({ event, idempotency: buildClaim('order-1', hash, NOW) });

    const outcomes = await Promise.all([
      send('same', first),
      send('same'),
      send('other'),
      store.ingest({ event: buildEvent(appId), idempotency: null }),
    ]);

    expect(outcomes).toEqual([
      { status: 'created' },
      { status: 'duplicate', eventId: first.id, createdAt: NOW },
      { status: 'conflict' },
      { status: 'created' },
    ]);
    expect(await countRows('events')).toBe(2);
  });

  it('splits a batch of large payloads instead of sending one huge statement', async () => {
    const store = new PostgresEventStore(pool);
    const query = vi.spyOn(pool, 'query');
    await Promise.all(
      Array.from({ length: 30 }, () =>
        store.ingest({
          event: buildEvent(appId, { payload: { text: 'x'.repeat(200_000) } }),
          idempotency: null,
        }),
      ),
    );
    // 30 × 200 KB = 6 MB, mỗi câu tối đa khoảng 4 MB.
    expect(query).toHaveBeenCalledTimes(2);
    expect(await countRows('events')).toBe(30);
  });
});

describe('batched fan-out (D-32)', () => {
  it('commits many events together; one failing step cancels only its own event', async () => {
    const endpoint = buildEndpoint(appId);
    await new PostgresEndpointStore(pool).insertWithinLimit(endpoint, 10);
    const events = Array.from({ length: 5 }, () => buildEvent(appId));
    const eventStore = new PostgresEventStore(pool);
    await Promise.all(
      events.map((event) => eventStore.ingest({ event, idempotency: null })),
    );
    const contracts = new PostgresEventContracts(pool);
    const store = new PostgresPendingDeliveryStore(pool);

    const outcomes = await settle(
      events.map((event, i) =>
        store.createPending(
          {
            eventId: event.id,
            createdAt: NOW,
            targets: [
              { id: newId('delivery', NOW.getTime()), endpointId: endpoint.id },
            ],
          },
          (tx) =>
            i === 3
              ? Promise.reject(new Error('step failed'))
              : contracts.markDispatched(event.id, NOW, tx),
        ),
      ),
    );

    expect(outcomes.map((o) => o === 'error')).toEqual(
      events.map((_, i) => i === 3),
    );
    const { rows } = await pool.query<{ id: string; deliveries: number }>(
      `SELECT e.id, count(d.id)::int AS deliveries FROM events e
       LEFT JOIN deliveries d ON d.event_id = e.id
       WHERE e.dispatched_at IS NULL GROUP BY e.id`,
    );
    expect(rows).toEqual([{ id: idToUuid(events[3]!.id), deliveries: 0 }]);
    expect(await countRows('deliveries')).toBe(4);
  });
});

describe('batched endpoint health (D-32)', () => {
  // Hai worker khóa cùng nhiều dòng theo hai thứ tự khác nhau thì chờ vòng nhau (deadlock). Khóa đúng thứ tự
  // ID thì không thể: kẹt ở dòng nhỏ nhất nghĩa là chưa giữ dòng nào khác.
  it('locks endpoints in id order, so that two workers cannot wait for each other in a circle', async () => {
    const store = new PostgresEndpointStore(pool);
    const endpoints = Array.from({ length: 40 }, () => buildEndpoint(appId));
    for (const endpoint of endpoints) {
      await store.insertWithinLimit(endpoint, 100);
    }
    const contracts = new PostgresEndpointContracts(pool);
    // Đưa vào theo thứ tự ngược với thứ tự phải khóa.
    const ids = endpoints.map(({ id }) => id).sort((a, b) => (a < b ? 1 : -1));

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM endpoints WHERE id = $1 FOR UPDATE', [
        idToUuid(ids.at(-1)!),
      ]);
      const reported = withTransaction(pool, async (client) => {
        const tx = toTransaction(client);
        await Promise.all(
          ids.map((id) =>
            contracts.recordOutcome(id, { succeeded: false, at: NOW }, tx),
          ),
        );
      });
      await untilSomeoneWaitsForLock();
      const { rows } = await pool.query(
        'SELECT id FROM endpoints FOR UPDATE SKIP LOCKED',
      );
      expect(rows).toHaveLength(ids.length - 1);
      await blocker.query('COMMIT');
      await reported;
    } finally {
      blocker.release();
    }
    expect((await store.findById(appId, ids[0]!))?.firstFailureAt).toEqual(NOW);
  });

  // Endpoint chập chờn thì mốc lỗi của nó đổi liên tục. Đang đổi mà chặn việc tạo delivery thì `dispatcher`
  // đứng theo, kéo cả sự kiện của khách khác nằm chung transaction (D-36).
  it('an outcome not committed yet does not hold up new deliveries to the same endpoint', async () => {
    const endpoint = buildEndpoint(appId);
    await new PostgresEndpointStore(pool).insertWithinLimit(endpoint, 10);
    const event = buildEvent(appId);
    await new PostgresEventStore(pool).ingest({ event, idempotency: null });
    // `lock_timeout`: phải chờ khóa quá 1 giây thì Postgres báo lỗi, thay vì test treo.
    const dispatcherPool = new pg.Pool({
      connectionString: db.url,
      options: '-c lock_timeout=1000',
    });
    try {
      await withTransaction(pool, async (client) => {
        await new PostgresEndpointContracts(pool).recordOutcome(
          endpoint.id,
          { succeeded: false, at: NOW },
          toTransaction(client),
        );
        await new PostgresPendingDeliveryStore(dispatcherPool).createPending(
          {
            eventId: event.id,
            createdAt: NOW,
            targets: [
              { id: newId('delivery', NOW.getTime()), endpointId: endpoint.id },
            ],
          },
          () => Promise.resolve(),
        );
      });
    } finally {
      await dispatcherPool.end();
    }
    expect(await countRows('deliveries')).toBe(1);
  });
});

/** Chờ tới khi có một câu lệnh của database test đang kẹt vì khóa (tối đa 5 giây). */
async function untilSomeoneWaitsForLock(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rowCount! > 0) return;
    await sleep(50);
  }
  throw new Error('nobody waits for a lock');
}
