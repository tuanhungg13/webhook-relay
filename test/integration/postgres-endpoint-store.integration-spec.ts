import pg from 'pg';
import { PostgresAccessStore } from '../../src/features/access/adapters/postgres/access-store.js';
import { PostgresEndpointContracts } from '../../src/features/endpoints/adapters/postgres/endpoint-contracts.js';
import { PostgresEndpointStore } from '../../src/features/endpoints/adapters/postgres/endpoint-store.js';
import { runMigrations } from '../../src/adapters/postgres/migrator.js';
import {
  toTransaction,
  withTransaction,
} from '../../src/adapters/postgres/transaction.js';
import { idToUuid } from '../../src/core/id.js';
import { CreateApp } from '../../src/features/access/use-cases/create-app.use-case.js';
import { systemClock } from '../../src/platform/clock.js';
import { createLogger } from '../../src/platform/logger.js';
import { describeEndpointContracts } from '../contract/endpoint-contracts.contract.js';
import {
  buildEndpoint,
  describeEndpointStoreContract,
} from '../contract/endpoint-store.contract.js';
import { memoryLogger } from '../support/api-test-app.js';
import { createTestDatabase } from './postgres-test-db.js';

/** Số request tạo song song trong ca EC9, giống thực nghiệm khi lập kế hoạch. */
const CONCURRENT_INSERTS = 40;
/** Giới hạn endpoint mỗi customer trong ca EC9. */
const LIMIT = 20;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: pg.Pool;

/** Tạo app thật trong database (endpoint có khóa ngoại tới `apps`). */
async function createApp() {
  const { appId } = await new CreateApp(
    new PostgresAccessStore(pool),
    systemClock,
  ).execute({ name: 'ShopX' });
  return appId;
}

beforeAll(async () => {
  db = await createTestDatabase();
  // Đủ kết nối để EC9 thật sự chạy song song nhiều transaction.
  pool = new pg.Pool({ connectionString: db.url, max: 20 });
  await runMigrations(pool, createLogger({ mode: 'test', level: 'silent' }));
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

// Mỗi ca cần store rỗng: xóa app kéo theo xóa endpoint (CASCADE).
describeEndpointStoreContract('postgres', async () => {
  await pool.query('TRUNCATE apps CASCADE');
  return { store: new PostgresEndpointStore(pool), createApp };
});

describeEndpointContracts('postgres', async () => {
  await pool.query('TRUNCATE apps CASCADE');
  return {
    store: new PostgresEndpointStore(pool),
    contracts: new PostgresEndpointContracts(pool),
    createApp,
    inTransaction: (step) =>
      withTransaction(pool, (client) => step(toTransaction(client))),
  };
});

describe('PostgresEndpointContracts in a transaction', () => {
  // Chạy nhầm trên pool thay vì trên `tx` thì mọi ca khác vẫn xanh, chỉ ca này đỏ.
  it('MC7: a rolled back transaction leaves no trace of recordOutcome, and sees its own writes', async () => {
    const store = new PostgresEndpointStore(pool);
    const contracts = new PostgresEndpointContracts(pool);
    const appId = await createApp();
    const endpoint = buildEndpoint(appId);
    await store.insertWithinLimit(endpoint, LIMIT);
    const query = { appId, customerId: 'cus_1', type: 'order.created' };

    await expect(
      withTransaction(pool, async (client) => {
        const tx = toTransaction(client);
        await contracts.recordOutcome(
          endpoint.id,
          { succeeded: false, at: new Date() },
          tx,
        );
        await client.query(
          'UPDATE endpoints SET disabled_at = now(), disabled_reason = $2 WHERE id = $1',
          [idToUuid(endpoint.id), 'manual'],
        );
        expect(await contracts.findSubscribed(query, tx)).toEqual([]);
        throw new Error('cancel');
      }),
    ).rejects.toThrow('cancel');

    expect(await store.findById(appId, endpoint.id)).toEqual(endpoint);
  });
});

describe('PostgresEndpointStore errors in the log', () => {
  // `pg` gắn nguyên dòng bị từ chối vào `detail`; ca này giữ cho dòng đó không vào log (SEC-13).
  it('a rejected row is logged without its secret', async () => {
    const memory = memoryLogger();
    const endpoint = { ...buildEndpoint(await createApp()), rateLimitRps: 0 };

    const error = await new PostgresEndpointStore(pool)
      .insertWithinLimit(endpoint, LIMIT)
      .then(() => null)
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      detail: expect.stringContaining(endpoint.secret) as string,
    });

    memory.logger.error({ err: error }, 'request failed');
    expect(memory.lines()[0]).toMatchObject({ err: { code: '23514' } });
    expect(memory.raw()).not.toContain(endpoint.secret);
  });
});

describe('PostgresEndpointStore concurrency', () => {
  it('EC9: 40 parallel inserts with max=20 → exactly 20 inserted, 20 rows (API-30)', async () => {
    const store = new PostgresEndpointStore(pool);
    const appId = await createApp();

    const outcomes = await Promise.all(
      Array.from({ length: CONCURRENT_INSERTS }, () =>
        store.insertWithinLimit(buildEndpoint(appId), LIMIT),
      ),
    );

    expect(outcomes.filter((o) => o === 'inserted')).toHaveLength(LIMIT);
    expect(outcomes.filter((o) => o === 'limit_exceeded')).toHaveLength(
      CONCURRENT_INSERTS - LIMIT,
    );
    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM endpoints WHERE app_id = $1',
      [idToUuid(appId)],
    );
    expect(rows[0]?.count).toBe(LIMIT);
  });

  it('list uses endpoints_by_app without a customer filter and endpoints_by_customer with one', async () => {
    // Dữ liệu giống thực nghiệm D2 của kế hoạch: 100 app × 200 endpoint xen kẽ theo thời gian,
    // 10 endpoint mỗi customer. `uuidv7()` có sẵn từ Postgres 18; ANALYZE cập nhật thống kê.
    const apps = await Promise.all(Array.from({ length: 100 }, createApp));
    await pool.query(
      `INSERT INTO endpoints (id, app_id, customer_id, url, event_types, secret,
         rate_limit_rps, max_concurrency, created_at, updated_at)
       SELECT uuidv7(), app_id, 'cus_' || (n % 20), 'https://a.example/h',
              ARRAY['order.created'], 'whsec_x', 50, 10, now(), now()
       FROM generate_series(1, 200) AS n, unnest($1::uuid[]) AS app_id`,
      [apps.map(idToUuid)],
    );
    await pool.query('ANALYZE endpoints');

    // Cùng câu SQL với `PostgresEndpointStore.list`; EXPLAIN cho biết chỉ mục được chọn.
    const plan = async (customerId: string | null) => {
      const { rows } = await pool.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT * FROM endpoints
         WHERE app_id = $1 AND deleted_at IS NULL
           AND ($2::text IS NULL OR customer_id = $2)
           AND ($3::uuid IS NULL OR id < $3)
         ORDER BY id DESC LIMIT $4`,
        [idToUuid(apps[0]!), customerId, null, 51],
      );
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    };
    expect(await plan(null)).toContain('endpoints_by_app');
    expect(await plan('cus_1')).toContain('endpoints_by_customer');
  });
});
