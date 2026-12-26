import { isDatabaseUnavailable } from '../../src/adapters/postgres/errors.js';
import { createPool } from '../../src/adapters/postgres/pool.js';
import { withTransaction } from '../../src/adapters/postgres/transaction.js';
import { createLogger } from '../../src/platform/logger.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestDatabase } from './postgres-test-db.js';

describe('createPool on real Postgres', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db.drop();
  });

  it('I1: applies server-side timeouts and a slow query is classed as unavailable', async () => {
    const pool = createPool(
      {
        DATABASE_URL: db.url,
        DB_POOL_SIZE: 1,
        DB_STATEMENT_TIMEOUT: 5_000,
        DB_IDLE_TX_TIMEOUT: 30_000,
      },
      createLogger({ mode: 'test', level: 'silent' }),
    );
    try {
      const statement = await pool.query('SHOW statement_timeout');
      const idle = await pool.query('SHOW idle_in_transaction_session_timeout');
      expect(statement.rows[0].statement_timeout).toBe('5s');
      expect(idle.rows[0].idle_in_transaction_session_timeout).toBe('30s');
    } finally {
      await pool.end();
    }

    const shortPool = createPool(
      {
        DATABASE_URL: db.url,
        DB_POOL_SIZE: 1,
        DB_STATEMENT_TIMEOUT: 200,
        DB_IDLE_TX_TIMEOUT: 30_000,
      },
      createLogger({ mode: 'test', level: 'silent' }),
    );
    try {
      const error = await shortPool
        .query('SELECT pg_sleep(2)')
        .catch((e: unknown) => e);
      expect(isDatabaseUnavailable(error)).toBe(true);
    } finally {
      await shortPool.end();
    }
  });

  // Kết nối đứt lúc KHÔNG có câu lệnh nào đang chạy thì `pg` phát sự kiện 'error' trên kết nối. Không ai
  // lắng nghe thì Node coi là lỗi không bắt được và cả tiến trình chết theo Postgres.
  it('I3: losing the connection between two statements of a transaction is an ordinary error', async () => {
    const pool = createPool(
      {
        DATABASE_URL: db.url,
        DB_POOL_SIZE: 2,
        DB_STATEMENT_TIMEOUT: 5_000,
        DB_IDLE_TX_TIMEOUT: 30_000,
      },
      createLogger({ mode: 'test', level: 'silent' }),
    );
    try {
      const failure = await withTransaction(pool, async (client) => {
        const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
        await pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
        await sleep(100);
        await client.query('SELECT 1');
      }).catch((error: unknown) => error);

      expect(isDatabaseUnavailable(failure)).toBe(true);
      expect((await pool.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it.each([
    ['waits for the disk unless told otherwise', undefined, 'on'],
    ['can commit without waiting', { waitForDisk: false }, 'off'],
  ])('I2: %s (D-34)', async (_, options, expected) => {
    const pool = createPool(
      {
        DATABASE_URL: db.url,
        DB_POOL_SIZE: 1,
        DB_STATEMENT_TIMEOUT: 5_000,
        DB_IDLE_TX_TIMEOUT: 30_000,
      },
      createLogger({ mode: 'test', level: 'silent' }),
      options,
    );
    try {
      const { rows } = await pool.query('SHOW synchronous_commit');
      expect(rows[0].synchronous_commit).toBe(expected);
    } finally {
      await pool.end();
    }
  });
});
