import { setTimeout as sleep } from 'node:timers/promises';
import { isRedisUnavailable } from '../../src/adapters/redis/client.js';
import {
  appendToStream,
  RedisStreamSource,
} from '../../src/adapters/redis/stream.js';
import { QueueConsumer } from '../../src/platform/queue-consumer.js';
import {
  createFreezableProxy,
  createTestRedis,
  type TestRedis,
} from './redis-test-db.js';

/** Stream và ngưỡng cắt dùng trong file này. */
const TARGET = { stream: 'test:jobs', maxLength: 1_000 };
/** Bỏ dở quá chừng này là được nhận lại; ngắn để test chạy nhanh. */
const MIN_IDLE_MS = 300;

let redis: TestRedis;

beforeAll(async () => {
  redis = await createTestRedis();
});

afterAll(() => {
  redis.close();
});

beforeEach(async () => {
  await redis.redis.flushDb();
});

/** Một thành viên của nhóm đọc, đi qua `url` nếu có. */
async function createSource(consumer: string, url?: string) {
  return new RedisStreamSource(
    {
      redis: await redis.connect({ url }),
      blockingRedis: await redis.connect({ url }),
    },
    {
      stream: TARGET.stream,
      group: 'workers',
      consumer,
      minIdleMs: MIN_IDLE_MS,
    },
  );
}

/** Đọc tới khi có tin, bỏ qua lượt rỗng do vừa tạo nhóm đọc. */
async function readSome(source: RedisStreamSource, count = 10) {
  for (let i = 0; i < 5; i++) {
    const messages = await source.read(count);
    if (messages.length > 0) return messages;
  }
  throw new Error('no message arrived');
}

describe('RedisStreamSource on real Redis', () => {
  it('delivers messages that entered before the group existed, in order, each to one member', async () => {
    await appendToStream(redis.redis, TARGET, ['a', 'b', 'c']);
    const first = await createSource('c1');
    const second = await createSource('c2');

    const got = await readSome(first, 2);
    const rest = await readSome(second);

    expect(got.map((m) => [m.body, m.deliveryCount])).toEqual([
      ['a', 1],
      ['b', 1],
    ]);
    expect(rest.map((m) => m.body)).toEqual(['c']);
  });

  it('ack removes the message for good, so the stream length is the work left', async () => {
    await appendToStream(redis.redis, TARGET, ['a', 'b']);
    const source = await createSource('c1');
    const [first] = await readSome(source);

    await source.ack(first!.messageId);

    expect(await redis.redis.xLen(TARGET.stream)).toBe(1);
    await sleep(MIN_IDLE_MS + 20);
    expect((await source.reclaim(10)).map((m) => m.body)).toEqual(['b']);
  });

  it('acknowledges messages that finish together, and only those', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `job-${i}`);
    await appendToStream(redis.redis, TARGET, ids);
    const source = await createSource('c1');
    const messages = await readSome(source, 50);

    await Promise.all(
      messages.slice(0, 47).map((m) => source.ack(m.messageId)),
    );

    expect(await redis.redis.xLen(TARGET.stream)).toBe(3);
    await sleep(MIN_IDLE_MS + 20);
    expect((await source.reclaim(50)).map((m) => m.body)).toEqual([
      'job-47',
      'job-48',
      'job-49',
    ]);
  });

  it('reclaim takes abandoned messages, counts deliveries, and two members never take the same one (DIS-05)', async () => {
    await appendToStream(redis.redis, TARGET, ['a']);
    const dead = await createSource('dead');
    const [one, two] = [await createSource('c1'), await createSource('c2')];
    await readSome(dead);

    expect(await one.reclaim(10)).toEqual([]);
    await sleep(MIN_IDLE_MS + 20);
    const taken = await Promise.all([one.reclaim(10), two.reclaim(10)]);

    expect(taken.flat().map((m) => [m.body, m.deliveryCount])).toEqual([
      ['a', 2],
    ]);
    await sleep(MIN_IDLE_MS + 20);
    expect((await two.reclaim(10))[0]).toMatchObject({ deliveryCount: 3 });
  });

  it('I5: losing all Redis data while waiting recreates the group and misses nothing', async () => {
    const source = await createSource('c1');
    await source.read(1);
    const waiting = source.read(10);
    await sleep(100);
    await redis.redis.flushDb();
    await appendToStream(redis.redis, TARGET, ['after-flush']);

    const messages = (await waiting).concat(await readSome(source));

    expect(messages.map((m) => m.body)).toEqual(['after-flush']);
  });

  it('I4: a silently hung Redis neither blocks reads forever nor prevents stopping', async () => {
    const proxy = await createFreezableProxy(redis.url);
    try {
      const source = await createSource('c1', proxy.url);
      const logger = { error: vi.fn() };
      const consumer = new QueueConsumer(
        {
          source,
          handle: () => Promise.resolve(),
          isOutage: isRedisUnavailable,
          logger,
        },
        {
          queue: TARGET.stream,
          concurrency: 5,
          reclaimIntervalMs: 60_000,
          maxDeliveries: 5,
        },
      );
      consumer.start();
      await sleep(200);
      proxy.freeze();

      const startedAt = performance.now();
      await vi.waitUntil(() => logger.error.mock.calls.length > 0, 8_000);
      await consumer.stop();

      // Chờ tin 1 giây + ân hạn 2 giây, cộng một lượt đọc nữa ở mức xấu nhất.
      expect(performance.now() - startedAt).toBeLessThan(8_000);
    } finally {
      await proxy.close();
    }
  });

  // `relay` xóa dòng outbox ngay sau khi đẩy xong: lỗi mà im lặng là mất sự kiện.
  it('appendToStream fails loudly when Redis refuses even one message', async () => {
    await redis.redis.set(TARGET.stream, 'not a stream');
    const failure = await appendToStream(redis.redis, TARGET, ['a', 'b']).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(isRedisUnavailable(failure)).toBe(false);
  });

  it('appendToStream trims the oldest messages of an overlong queue (BP-03)', async () => {
    const ids = Array.from({ length: 1_000 }, (_, i) => `job-${i}`);
    await appendToStream(redis.redis, { ...TARGET, maxLength: 100 }, ids);
    const length = await redis.redis.xLen(TARGET.stream);
    // `~` cắt theo khối nên còn dư một ít, nhưng không thể còn nguyên.
    expect(length).toBeGreaterThanOrEqual(100);
    expect(length).toBeLessThan(400);
  });
});
