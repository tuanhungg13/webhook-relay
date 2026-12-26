import { loadDispatcherConfig } from './config.js';

describe('loadDispatcherConfig', () => {
  it('applies the defaults of spec 13', () => {
    expect(
      loadDispatcherConfig({
        DATABASE_URL: 'postgres://whr:whr@localhost:5432/whr',
        REDIS_URL: 'redis://:whr@localhost:6381',
      }),
    ).toMatchObject({
      DB_POOL_SIZE: 5,
      DISPATCHER_CONCURRENCY: 500,
      XAUTOCLAIM_INTERVAL: 30_000,
      CLAIM_MIN_IDLE: 60_000,
      MAX_DELIVERY_COUNT: 5,
    });
  });

  it('requires a database and a Redis', () => {
    expect(() => loadDispatcherConfig({})).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL/,
    );
  });
});
