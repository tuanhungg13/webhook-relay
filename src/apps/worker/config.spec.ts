import { loadWorkerConfig } from './config.js';

const DATABASE_URL = 'postgres://whr:whr@localhost:5432/whr';

describe('loadWorkerConfig', () => {
  const APP_ENV = 'development';
  const load = (env: Record<string, string> = {}) =>
    loadWorkerConfig({ DATABASE_URL, APP_ENV, ...env });

  it('applies the spec 13 defaults (U4)', () => {
    expect(load()).toEqual({
      APP_ENV,
      ALLOW_INSECURE_HTTP: false,
      SSRF_ALLOWLIST: '',
      WORKER_CONCURRENCY: 200,
      WORKER_IDLE_SLEEP: 200,
      REQUEST_TIMEOUT: 10_000,
      CONNECT_TIMEOUT: 3_000,
      LEASE_DURATION: 30_000,
      MAX_ATTEMPTS: 8,
      RETRY_DELAYS: [
        5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000,
        36_000_000,
      ],
      LOG_LEVEL: 'info',
      SHUTDOWN_TIMEOUT: 25_000,
      DATABASE_URL,
      DB_POOL_SIZE: 20,
      DB_STATEMENT_TIMEOUT: 5_000,
      DB_IDLE_TX_TIMEOUT: 30_000,
    });
  });

  it('accepts shortened millisecond delays for tests (RTY-03)', () => {
    expect(
      load({ RETRY_DELAYS: '20ms, 20ms', MAX_ATTEMPTS: '3' }).RETRY_DELAYS,
    ).toEqual([20, 20]);
  });

  it('names the bad item of RETRY_DELAYS', () => {
    expect(() => load({ RETRY_DELAYS: '5s,soon', MAX_ATTEMPTS: '3' })).toThrow(
      /RETRY_DELAYS.*"soon"/,
    );
  });

  it('requires MAX_ATTEMPTS = RETRY_DELAYS + 1 (U4)', () => {
    expect(() => load({ RETRY_DELAYS: '1s,1s,1s,1s,1s,1s' })).toThrow(
      /MAX_ATTEMPTS/,
    );
  });

  it('requires LEASE_DURATION >= REQUEST_TIMEOUT + 15s (WRK-03, U4)', () => {
    expect(() => load({ LEASE_DURATION: '20s' })).toThrow(/LEASE_DURATION/);
    expect(load({ LEASE_DURATION: '25s' }).LEASE_DURATION).toBe(25_000);
  });

  it('requires CONNECT_TIMEOUT < REQUEST_TIMEOUT (U4)', () => {
    expect(() => load({ CONNECT_TIMEOUT: '10s' })).toThrow(/CONNECT_TIMEOUT/);
  });

  it('refuses ALLOW_INSECURE_HTTP and SSRF_ALLOWLIST in production (SEC-05, U4)', () => {
    expect(() =>
      load({ APP_ENV: 'production', ALLOW_INSECURE_HTTP: 'true' }),
    ).toThrow(/ALLOW_INSECURE_HTTP.*production/);
    expect(() =>
      load({ APP_ENV: 'production', SSRF_ALLOWLIST: '10.0.0.0/8' }),
    ).toThrow(/SSRF_ALLOWLIST.*production/);
  });

  it('lists every invalid variable at once (DEP-10, U4)', () => {
    expect(() =>
      load({
        WORKER_CONCURRENCY: '0',
        LEASE_DURATION: '20s',
        CONNECT_TIMEOUT: '10s',
        RETRY_DELAYS: '1s',
      }),
    ).toThrow(
      /(?=[\s\S]*WORKER_CONCURRENCY)(?=[\s\S]*LEASE_DURATION)(?=[\s\S]*CONNECT_TIMEOUT)(?=[\s\S]*MAX_ATTEMPTS)/,
    );
  });
});
