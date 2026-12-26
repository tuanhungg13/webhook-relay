import { MicroBatcher, type MicroBatcherOptions } from './micro-batcher.js';

/** Lỗi mà `shouldSplit` của các test coi là "hạ tầng chết", không chia nhỏ. */
const OUTAGE = new Error('database is down');

/**
 * Bộ gom lô mà mỗi lô treo tới khi test gọi `finish`; kết quả của `n` là `n * 10`. Lô chứa số âm thì lỗi.
 */
function createBatcher(options: Partial<MicroBatcherOptions<number>> = {}) {
  const batches: number[][] = [];
  const waiting: Array<() => void> = [];
  const batcher = new MicroBatcher<number, number>(
    async (items) => {
      batches.push(items);
      await new Promise<void>((resolve) => waiting.push(resolve));
      if (items.some((n) => n < 0)) throw new Error('bad item');
      if (items.includes(0)) throw OUTAGE;
      return items.map((n) => n * 10);
    },
    {
      maxBatch: 100,
      maxConcurrent: 1,
      shouldSplit: (error) => error !== OUTAGE,
      ...options,
    },
  );
  /** Thả lần lượt mọi lô, kể cả lô sinh ra sau đó, tới khi không còn lô nào treo. */
  const finish = async () => {
    for (let idle = 0; idle < 3;) {
      const next = waiting.shift();
      if (next) next();
      idle = next ? 0 : idle + 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { batcher, batches, finish };
}

describe('MicroBatcher (D-32)', () => {
  it('B1: runs a lone call at once, without waiting for company', async () => {
    const { batcher, batches, finish } = createBatcher();
    const result = batcher.call(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(batches).toEqual([[1]]);
    await finish();
    expect(await result).toBe(10);
  });

  it('B2: calls made while a batch runs leave together in the next one, each with its own result', async () => {
    const { batcher, batches, finish } = createBatcher();
    const first = batcher.call(1);
    await new Promise((resolve) => setImmediate(resolve));
    const others = [batcher.call(2), batcher.call(3), batcher.call(4)];
    await finish();
    expect(batches).toEqual([[1], [2, 3, 4]]);
    expect(await Promise.all([first, ...others])).toEqual([10, 20, 30, 40]);
  });

  it('B3: never exceeds the batch size nor the number of batches at once', async () => {
    const { batcher, batches, finish } = createBatcher({
      maxBatch: 2,
      maxConcurrent: 2,
    });
    const results = Promise.all([1, 2, 3, 4, 5].map((n) => batcher.call(n)));
    await new Promise((resolve) => setImmediate(resolve));
    expect(batches).toEqual([
      [1, 2],
      [3, 4],
    ]);
    await finish();
    expect(batches).toHaveLength(3);
    expect(await results).toEqual([10, 20, 30, 40, 50]);
  });

  it('B4: closes a batch when it gets too heavy, but always takes at least one', async () => {
    const { batcher, batches, finish } = createBatcher({
      weight: { of: (n) => n, max: 10 },
    });
    const results = Promise.all([50, 4, 6, 1].map((n) => batcher.call(n)));
    await finish();
    expect(batches).toEqual([[50], [4, 6], [1]]);
    await results;
  });

  it('B5: one bad item fails alone, everything around it succeeds', async () => {
    const { batcher, batches, finish } = createBatcher();
    const items = Array.from({ length: 64 }, (_, i) => (i === 40 ? -1 : i + 1));
    const settled = Promise.allSettled(items.map((n) => batcher.call(n)));
    await finish();
    const results = await settled;
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(results[40]).toMatchObject({ reason: new Error('bad item') });
    expect(results[63]).toEqual({ status: 'fulfilled', value: 640 });
    // Chia đôi: 1 lô gốc + 2 lô cho mỗi lần chia, 64 = 2^6.
    expect(batches).toHaveLength(13);
  });

  it('B6: an outage fails the whole batch at once instead of trying the parts', async () => {
    const { batcher, batches, finish } = createBatcher();
    const settled = Promise.allSettled([0, 1, 2].map((n) => batcher.call(n)));
    await finish();
    expect(batches).toHaveLength(1);
    expect(await settled).toEqual(
      Array(3).fill({ status: 'rejected', reason: OUTAGE }),
    );
  });

  it('B7: keeps working after a failed batch', async () => {
    const { batcher, finish } = createBatcher();
    const failed = batcher.call(-1).catch((error: Error) => error.message);
    await finish();
    expect(await failed).toBe('bad item');
    const next = batcher.call(7);
    await finish();
    expect(await next).toBe(70);
  });
});
