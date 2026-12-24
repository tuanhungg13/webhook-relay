import { loadDatabaseConfig, parseDurationMs } from './config.js';

describe('parseDurationMs', () => {
  it.each([
    ['100ms', 100],
    ['25s', 25_000],
    ['5m', 300_000],
    ['2h', 7_200_000],
  ])('parses %s', (input, expected) => {
    expect(parseDurationMs(input)).toBe(expected);
  });

  it.each(['', '10', '1.5s', '-1s', '5d'])('rejects %j', (input) => {
    expect(() => parseDurationMs(input)).toThrow(/invalid duration/);
  });
});

const DATABASE_URL = 'postgres://whr:whr@localhost:5432/whr';

describe('loadDatabaseConfig', () => {
  it('requires DATABASE_URL', () => {
    expect(() => loadDatabaseConfig({})).toThrow(/DATABASE_URL/);
  });

  it('defaults the pool to a single connection', () => {
    const config = loadDatabaseConfig({ DATABASE_URL });
    expect(config.DB_POOL_SIZE).toBe(1);
    expect(config.DB_STATEMENT_TIMEOUT).toBe(5_000);
  });

  it('accepts a postgres URL', () => {
    expect(
      loadDatabaseConfig({
        DATABASE_URL: 'postgres://whr:whr@localhost:5432/whr',
      }).DATABASE_URL,
    ).toBe('postgres://whr:whr@localhost:5432/whr');
  });
});
