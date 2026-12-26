import pg from 'pg';
import { runMigrations } from '../../src/adapters/postgres/migrator.js';
import {
  isRedisUnavailable,
  type Redis,
} from '../../src/adapters/redis/client.js';
import { toTransaction } from '../../src/adapters/postgres/transaction.js';
import { RedisStreamSource } from '../../src/adapters/redis/stream.js';
import { handleEventMessage } from '../../src/apps/dispatcher/handle-event-message.js';
import { type Id, idToUuid } from '../../src/core/id.js';
import { PostgresAccessStore } from '../../src/features/access/adapters/postgres/access-store.js';
import { CreateApp } from '../../src/features/access/use-cases/create-app.use-case.js';
import { PostgresEndpointStore } from '../../src/features/endpoints/adapters/postgres/endpoint-store.js';
import { PostgresEventContracts } from '../../src/features/ingestion/adapters/postgres/event-contracts.js';
import { PostgresEventStore } from '../../src/features/ingestion/adapters/postgres/event-store.js';
import { PostgresOutboxStore } from '../../src/features/ingestion/adapters/postgres/outbox-store.js';
import { PostgresUndispatchedEventStore } from '../../src/features/ingestion/adapters/postgres/undispatched-event-store.js';
import {
  EVENT_STREAM,
  RedisEventQueue,
} from '../../src/features/ingestion/adapters/redis/event-queue.js';
import { RelayOutbox } from '../../src/features/ingestion/use-cases/relay-outbox.use-case.js';
import { RequeueUndispatchedEvents } from '../../src/features/ingestion/use-cases/requeue-undispatched-events.use-case.js';
import { systemClock } from '../../src/platform/clock.js';
import { createLogger } from '../../src/platform/logger.js';
import { PollingLoop } from '../../src/platform/polling-loop.js';
import { QueueConsumer } from '../../src/platform/queue-consumer.js';
import { buildEndpoint } from '../contract/endpoint-store.contract.js';
import { buildEvent } from '../contract/event-store.contract.js';
import { createFanOut } from '../support/fan-out.js';
import { createTestDatabase } from './postgres-test-db.js';
import { captureQueries, plannedIndexes } from './query-plan.js';
import {
  createFreezableProxy,
  createTestRedis,
  type TestRedis,
} from './redis-test-db.js';

/** Logger im lặng dùng chung trong file. */
const logger = createLogger({ mode: 'test', level: 'silent' });
/** Mười phút: `RECONCILE_STALE_AFTER` mặc định. */
const STALE_MS = 600_000;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: pg.Pool;
let redis: TestRedis;
let appId: Id<'app'>;
/** Việc dọn dẹp (dừng vòng lặp...) chạy ngược thứ tự sau mỗi ca. */
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  [db, redis] = await Promise.all([createTestDatabase(), createTestRedis()]);
  pool = new pg.Pool({ connectionString: db.url, max: 20 });
  await runMigrations(pool, logger);
});

afterAll(async () => {
  redis.close();
  await pool.end();
  await db.drop();
});

beforeEach(async () => {
  await redis.redis.flushDb();
  await pool.query('TRUNCATE apps CASCADE');
  ({ appId } = await new CreateApp(
    new PostgresAccessStore(pool),
    systemClock,
  ).execute({ name: 'ShopX' }));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Nhận `count` sự kiện của `cus_1` lúc `createdAt`; mỗi sự kiện kèm một dòng outbox. */
async function ingest(count: number, createdAt = new Date()) {
  const store = new PostgresEventStore(pool);
  const events = Array.from({ length: count }, () =>
    buildEvent(appId, { createdAt }),
  );
  await Promise.all(
    events.map((event) => store.ingest({ event, idempotency: null })),
  );
  return events.map((event) => event.id);
}

/** Use case relay thật; `client` để đi qua một kết nối Redis khác. */
const createRelay = (batchSize = 500, client: Redis = redis.redis) =>
  new RelayOutbox(
    new PostgresOutboxStore(pool),
    new RedisEventQueue(client, 1_000_000),
    batchSize,
  );

/** Use case R2b thật, đồng hồ đứng ở `now`. */
const createRequeue = (now: Date) =>
  new RequeueUndispatchedEvents(
    new PostgresUndispatchedEventStore(pool),
    new RedisEventQueue(redis.redis, 1_000_000),
    { now: () => now },
    STALE_MS,
  );

/** Nội dung mọi tin đang nằm trong hàng đợi sự kiện, theo thứ tự. */
async function queued(): Promise<string[]> {
  const entries = await redis.redis.xRange(EVENT_STREAM, '-', '+');
  return (entries ?? []).map((entry) => entry.message.id!);
}

/** Đếm dòng của `table`. */
async function countRows(table: 'outbox' | 'deliveries'): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return rows[0]!.n;
}

/** Chạy một `dispatcher` thật (vòng đọc + fan-out); trả vòng đọc để ca test tự dừng. */
async function startDispatcher(consumerName: string) {
  const consumer = new QueueConsumer(
    {
      source: new RedisStreamSource(
        { redis: redis.redis, blockingRedis: await redis.connect() },
        {
          stream: EVENT_STREAM,
          group: 'dispatcher',
          consumer: consumerName,
          minIdleMs: 100,
        },
      ),
      handle: (body) => handleEventMessage(body, createFanOut(pool), logger),
      isOutage: isRedisUnavailable,
      logger,
    },
    {
      queue: EVENT_STREAM,
      concurrency: 5,
      reclaimIntervalMs: 50,
      maxDeliveries: 5,
    },
  );
  consumer.start();
  cleanups.push(() => consumer.stop());
  return consumer;
}

describe('outbox relay', () => {
  it('moves events to the queue in order, a batch at a time, and empties the outbox (REL-01, REL-07)', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(...(await ingest(1)));
    const relay = createRelay(3);

    expect(await relay.execute()).toEqual({ relayed: 3, full: true });
    expect(await relay.execute()).toEqual({ relayed: 2, full: false });
    expect(await relay.execute()).toEqual({ relayed: 0, full: false });

    expect(await queued()).toEqual(ids);
    expect(await countRows('outbox')).toBe(0);
  });

  it('I2: two relays running together move each of 2,000 events exactly once (REL-04)', async () => {
    const ids = await ingest(2_000);
    const drain = async () => {
      const relay = createRelay(100);
      while ((await relay.execute()).relayed > 0);
    };

    await Promise.all([drain(), drain()]);

    // Relay này bỏ qua dòng relay kia đang khóa, nên có thể nghỉ sớm; chạy nốt phần còn lại.
    await drain();
    expect((await queued()).sort()).toEqual([...ids].sort());
    expect(await countRows('outbox')).toBe(0);
  });

  it('keeps the outbox when the queue refuses the batch (REL-02)', async () => {
    await ingest(2);
    await redis.redis.set(EVENT_STREAM, 'not a stream');
    await expect(createRelay().execute()).rejects.toThrow();
    expect(await countRows('outbox')).toBe(2);
  });

  it('I3: a silently hung Redis is given up after the publish timeout, leaving no open transaction (REL-05)', async () => {
    const proxy = await createFreezableProxy(redis.url);
    cleanups.push(() => proxy.close());
    const slow = await redis.connect({ url: proxy.url, commandTimeoutMs: 300 });
    const [id] = await ingest(1);
    const relay = createRelay(500, slow);
    proxy.freeze();

    const startedAt = performance.now();
    await expect(relay.execute()).rejects.toThrow();
    expect(performance.now() - startedAt).toBeLessThan(1_500);

    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    );
    expect(rows[0]!.n).toBe(0);
    expect(await countRows('outbox')).toBe(1);

    proxy.thaw();
    await vi.waitUntil(
      () =>
        relay.execute().then(
          ({ relayed }) => relayed === 1,
          () => false,
        ),
      5_000,
    );
    // Lệnh quá hạn có thể vẫn được chạy: tin trùng là chấp nhận được, mất tin thì không.
    expect(new Set(await queued())).toEqual(new Set([id]));
    expect(await countRows('outbox')).toBe(0);
  });
});

describe('dispatcher', () => {
  it('I1: events relayed twice still give one delivery per endpoint, and leave the queue empty (REL-03, DIS-02)', async () => {
    const endpoints = new PostgresEndpointStore(pool);
    await endpoints.insertWithinLimit(buildEndpoint(appId), 100);
    await endpoints.insertWithinLimit(buildEndpoint(appId), 100);
    const ids = await ingest(50);
    // Relay đẩy xong nhưng commit lỗi thì lượt sau đẩy lại đúng các tin đó.
    await new RedisEventQueue(redis.redis, 1_000_000).publish(ids);
    await createRelay().execute();
    expect(await queued()).toHaveLength(100);

    await startDispatcher('d1');
    await startDispatcher('d2');
    await vi.waitUntil(async () => (await queued()).length === 0, 10_000);

    expect(await countRows('deliveries')).toBe(100);
    const { rows } = await pool.query(
      'SELECT 1 FROM events WHERE dispatched_at IS NULL',
    );
    expect(rows).toEqual([]);
  });

  it('takes over the messages of a dispatcher that died holding them (DIS-05)', async () => {
    await new PostgresEndpointStore(pool).insertWithinLimit(
      buildEndpoint(appId),
      100,
    );
    await ingest(3);
    await createRelay().execute();
    await redis.redis.xGroupCreate(EVENT_STREAM, 'dispatcher', '0');
    await redis.redis.xReadGroup('dispatcher', 'dead', {
      key: EVENT_STREAM,
      id: '>',
    });

    await startDispatcher('alive');
    await vi.waitUntil(async () => (await queued()).length === 0, 10_000);

    expect(await countRows('deliveries')).toBe(3);
  });

  // Bẫy đã đo: lúc hàng đợi rỗng, thống kê nói chỉ mục `events_undispatched` gần như không có gì, nên
  // Postgres dùng nó thay cho khóa chính và phải dò MỌI sự kiện đang tồn cho mỗi lần đánh dấu.
  it('marks an event through the primary key, even when the statistics say nothing is waiting', async () => {
    const [id] = await ingest(500);
    await pool.query('UPDATE events SET dispatched_at = created_at');
    await pool.query('VACUUM (ANALYZE) events');
    await pool.query('UPDATE events SET dispatched_at = NULL');

    const [query] = await captureQueries((client) =>
      new PostgresEventContracts(pool).markDispatched(
        id!,
        new Date(),
        toTransaction(client),
      ),
    );

    expect(await plannedIndexes(pool, query!)).toEqual(['events_pkey']);
  });
});

describe('reconciler R2b', () => {
  const NOW = new Date('2026-12-25T10:00:00Z');
  const ago = (ms: number) => new Date(NOW.getTime() - ms);

  it('requeues only events that left the outbox long ago without being dispatched, once per period (RCN-03)', async () => {
    const [lost] = await ingest(1, ago(STALE_MS + 1_000));
    const [recent] = await ingest(1, ago(STALE_MS - 1_000));
    const [done] = await ingest(1, ago(STALE_MS + 1_000));
    await createFanOut(pool).execute(done!);
    // Ba sự kiện trên đã rời outbox; sự kiện cuối thì relay vẫn đang giữ.
    await pool.query('DELETE FROM outbox');
    await ingest(1, ago(STALE_MS + 1_000));

    expect(await createRequeue(NOW).execute()).toEqual({
      requeued: 1,
      full: false,
    });
    expect(await queued()).toEqual([lost]);

    // Ngay sau đó, và ngay trước khi hết khoảng chờ: không đẩy lại nữa.
    const beforeNext = new Date(NOW.getTime() + STALE_MS);
    expect((await createRequeue(NOW).execute()).requeued).toBe(0);
    await createFanOut(pool).execute(recent!);
    expect((await createRequeue(beforeNext).execute()).requeued).toBe(0);
    const next = new Date(NOW.getTime() + STALE_MS + 1);
    expect((await createRequeue(next).execute()).requeued).toBe(1);
  });

  it('two reconcilers running together requeue each event once (RCN-02)', async () => {
    const ids = await ingest(200, ago(STALE_MS + 1_000));
    await pool.query('DELETE FROM outbox');

    const results = await Promise.all([
      createRequeue(NOW).execute(),
      createRequeue(NOW).execute(),
    ]);

    expect(results[0].requeued + results[1].requeued).toBe(200);
    expect((await queued()).sort()).toEqual([...ids].sort());
  });

  it('C6 in small: Redis loses everything between relay and dispatcher, the events still get their deliveries', async () => {
    await new PostgresEndpointStore(pool).insertWithinLimit(
      buildEndpoint(appId),
      100,
    );
    const ids = await ingest(5);
    await createRelay().execute();
    await redis.redis.flushDb();
    expect(await countRows('outbox')).toBe(0);

    await startDispatcher('d1');
    const later = new Date(Date.now() + STALE_MS + 1_000);
    const loop = new PollingLoop(
      async () => {
        await createRequeue(later).execute();
        return 'idle';
      },
      { idleMs: 50, logger },
    );
    loop.start();
    cleanups.push(() => loop.stop());
    await vi.waitUntil(async () => (await countRows('deliveries')) === 5);

    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(DISTINCT event_id)::int AS n FROM deliveries
       WHERE event_id = ANY($1::uuid[])`,
      [ids.map(idToUuid)],
    );
    expect(rows[0]!.n).toBe(5);
  });
});
