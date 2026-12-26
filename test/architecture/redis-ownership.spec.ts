import { globSync, readFileSync } from 'node:fs';
import { redisMembersUsed, stringsStartingWith } from './source-usage.js';

/**
 * Khóa Redis (hàng đợi, lịch retry...) → module sở hữu (ARCH-26), giống bảng Postgres ở ARCH-16. Chỉ
 * `features/<module>/adapters/redis/` được viết tên khóa đó. Thêm khóa mới thì khai chủ ở đây, không thì
 * test đỏ.
 */
const REDIS_KEY_OWNERS: Record<string, string> = {
  'whr:events': 'ingestion',
};

/** Mọi khóa Redis của dự án bắt đầu bằng tiền tố này. */
const KEY_PREFIX = 'whr:';

/**
 * Thứ duy nhất code ngoài adapter Redis được đụng tới trên một kết nối: xem nó nối chưa và đóng nó lại.
 * Đọc hay ghi dữ liệu thì phải qua adapter của module sở hữu.
 */
const LIFECYCLE_MEMBERS = new Set(['isReady', 'destroy']);

/** Đường dẫn (dấu `/`) của mọi file chạy thật trong `src`. */
const SOURCE_FILES = globSync('src/**/*.ts')
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => !file.endsWith('.spec.ts'))
  .sort();

/** Adapter Redis của module nào; file khác thì null. */
function redisModule(file: string): string | null {
  return /^src\/features\/([^/]+)\/adapters\/redis\//.exec(file)?.[1] ?? null;
}

/** Thành viên bị cấm mà `source` dùng trên một kết nối Redis. */
function forbiddenMembers(source: string): string[] {
  return redisMembersUsed(source)
    .filter(({ text }) => !LIFECYCLE_MEMBERS.has(text.split('.')[1]!))
    .map(({ text, line }) => `${line} ${text}`);
}

describe('Redis key ownership (ARCH-26)', () => {
  it('every key is written only in the Redis adapter of its owner', () => {
    const uses = SOURCE_FILES.flatMap((file) =>
      stringsStartingWith(readFileSync(file, 'utf8'), KEY_PREFIX).map(
        ({ text, line }) => ({ text, line, file }),
      ),
    );
    const violations = uses
      .filter(({ text, file }) => {
        const owner = REDIS_KEY_OWNERS[text];
        return owner === undefined || owner !== redisModule(file);
      })
      .map(({ text, line, file }) => `${file}:${line} ${text}`);
    expect(violations).toEqual([]);
    // Khóa đã khai mà không ai dùng nghĩa là bảng trên đã cũ, hoặc bộ kiểm không còn thấy gì.
    expect(new Set(uses.map(({ text }) => text))).toEqual(
      new Set(Object.keys(REDIS_KEY_OWNERS)),
    );
  });

  it('code outside the Redis adapters only opens and closes connections', () => {
    const violations = SOURCE_FILES.filter(
      (file) => !file.includes('/adapters/redis/'),
    ).flatMap((file) =>
      forbiddenMembers(readFileSync(file, 'utf8')).map(
        (member) => `${file}:${member}`,
      ),
    );
    expect(violations).toEqual([]);
  });
});

// Bộ kiểm mà không bắt được gì thì mọi test ở trên xanh giả; các ca này giữ cho nó bắt thật.
describe('the checks themselves', () => {
  it.each([
    ['a parameter', 'const f = (r: Redis) => r.del(KEY);', '1 r.del'],
    [
      'a new connection',
      "const c = createRedis(x, y);\nc.set('a', '1');",
      '2 c.set',
    ],
    [
      'a destructured connection',
      'const f = (d: { redis: Redis }) => { const { redis } = d; redis.xAdd(); };',
      '1 redis.xAdd',
    ],
    [
      'a property',
      'const f = (d: { redis: Redis }) => d.redis.flushAll();',
      '1 redis.flushAll',
    ],
  ])('finds a command on %s', (_, source, expected) => {
    expect(forbiddenMembers(source)).toEqual([expected]);
  });

  it('allows the lifecycle of a connection and members of other things', () => {
    const source = `
      const redis = createRedis(config, logger);
      if (!redis.isReady) redis.destroy();
      map.set('a', 1);
      // redis.del(KEY) in a comment
    `;
    expect(forbiddenMembers(source)).toEqual([]);
  });

  it('finds keys in plain and template strings, not inside other text', () => {
    const source =
      "a('whr:events'); b(`whr:lock:${id}`); c('postgres://whr:whr@db');";
    expect(
      stringsStartingWith(source, KEY_PREFIX).map(({ text }) => text),
    ).toEqual(['whr:events', 'whr:lock:']);
  });
});
