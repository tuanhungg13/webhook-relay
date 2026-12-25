import { loadReconcilerConfig } from './config.js';

describe('loadReconcilerConfig', () => {
  it('applies the defaults of spec 13', () => {
    expect(
      loadReconcilerConfig({
        DATABASE_URL: 'postgres://whr:whr@localhost:5432/whr',
        REDIS_URL: 'redis://:whr@localhost:6381',
      }),
    ).toMatchObject({
      DB_POOL_SIZE: 2,
      STREAM_MAXLEN: 1_000_000,
      RECONCILE_INTERVAL: 30_000,
      RECONCILE_STALE_AFTER: 600_000,
    });
  });
});
