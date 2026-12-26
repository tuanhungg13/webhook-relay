import { loadRelayConfig } from './config.js';

/** Biến bắt buộc, đủ để tiến trình khởi động với mọi giá trị khác lấy mặc định. */
const VALID = {
  DATABASE_URL: 'postgres://whr:whr@localhost:5432/whr',
  REDIS_URL: 'redis://:whr@localhost:6381',
};

describe('loadRelayConfig', () => {
  it('applies the defaults of spec 13', () => {
    expect(loadRelayConfig(VALID)).toMatchObject({
      DB_POOL_SIZE: 2,
      STREAM_MAXLEN: 1_000_000,
      RELAY_BATCH_SIZE: 500,
      RELAY_IDLE_SLEEP: 100,
      RELAY_PUBLISH_TIMEOUT: 2_000,
    });
  });

  it('refuses a publish timeout that would outlive the database transaction (REL-05)', () => {
    const env = { ...VALID, DB_IDLE_TX_TIMEOUT: '2s' };
    expect(() => loadRelayConfig(env)).toThrow(/RELAY_PUBLISH_TIMEOUT/);
    expect(() =>
      loadRelayConfig({ ...env, RELAY_PUBLISH_TIMEOUT: '1999ms' }),
    ).not.toThrow();
  });

  it('reports every bad variable at once, without repeating the Redis password (DEP-10, SEC-13)', () => {
    const load = () =>
      loadRelayConfig({
        REDIS_URL: 'http://:top-secret@localhost',
        RELAY_BATCH_SIZE: '0',
      });
    expect(load).toThrow(/DATABASE_URL[\s\S]*REDIS_URL[\s\S]*RELAY_BATCH_SIZE/);
    expect(load).not.toThrow(/top-secret/);
  });
});
