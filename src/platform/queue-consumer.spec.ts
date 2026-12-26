import { setTimeout as sleep } from 'node:timers/promises';
import {
  type MessageSource,
  QueueConsumer,
  type QueueConsumerOptions,
  type QueueMessage,
} from './queue-consumer.js';

/** Lỗi mà `isOutage` của các test coi là "database hay Redis đang chết". */
const OUTAGE = new Error('database is down');

/** Hàng đợi giả trong bộ nhớ: `fresh` là tin mới, `abandoned` là tin bị bỏ dở. */
class FakeSource implements MessageSource {
  readonly fresh: QueueMessage[] = [];
  readonly abandoned: QueueMessage[] = [];
  readonly acked: string[] = [];
  readonly readCounts: number[] = [];
  reclaims = 0;
  /** Đặt lỗi thì mọi lần đọc đều ném lỗi đó. */
  readError: Error | null = null;

  /** Thêm tin mới có nội dung `body`. */
  push(...bodies: string[]): void {
    for (const body of bodies) {
      this.fresh.push({ messageId: `m-${body}`, body, deliveryCount: 1 });
    }
  }

  /** Hết tin thì chờ 5 ms, thay cho lệnh chờ của Redis. */
  async read(count: number): Promise<QueueMessage[]> {
    this.readCounts.push(count);
    if (this.readError) throw this.readError;
    if (this.fresh.length === 0) await sleep(5);
    return this.fresh.splice(0, count);
  }

  /** Trả tin bỏ dở, như `XCLAIM`. */
  reclaim(count: number): Promise<QueueMessage[]> {
    this.reclaims++;
    return Promise.resolve(this.abandoned.splice(0, count));
  }

  /** Ghi lại tin đã xác nhận. */
  ack(messageId: string): Promise<void> {
    this.acked.push(messageId);
    return Promise.resolve();
  }
}

/** Bên xử lý giả: mỗi tin treo tới khi test gọi `finishOne` / `finishAll`. */
class HangingHandler {
  active = 0;
  maxActive = 0;
  started = 0;
  private readonly waiting: Array<() => void> = [];
  /** Đếm việc đang chạy rồi treo tới khi được thả. */
  readonly handle = async (): Promise<void> => {
    this.started++;
    this.maxActive = Math.max(this.maxActive, ++this.active);
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active--;
  };
  /** Thả tin treo lâu nhất. */
  finishOne(): void {
    this.waiting.shift()?.();
  }
  /** Thả mọi tin đang treo. */
  finishAll(): void {
    this.waiting.splice(0).forEach((resolve) => resolve());
  }
}

/** Chờ tới khi `check` đúng (tối đa 2 giây), để test không phụ thuộc thứ tự microtask. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await sleep(10);
  expect(check()).toBe(true);
}

let consumer: QueueConsumer | undefined;
afterEach(async () => {
  await consumer?.stop();
  consumer = undefined;
});

/** Dựng và chạy vòng đọc trên `source`. */
function startConsumer(
  source: FakeSource,
  handle: (body: string) => Promise<void>,
  options: Partial<QueueConsumerOptions> = {},
) {
  const logger = { error: vi.fn() };
  consumer = new QueueConsumer(
    { source, handle, isOutage: (error) => error === OUTAGE, logger },
    {
      queue: 'q',
      concurrency: 3,
      reclaimIntervalMs: 60_000,
      maxDeliveries: 5,
      ...options,
    },
  );
  consumer.start();
  return logger;
}

describe('QueueConsumer', () => {
  it('Q1: never runs more than the concurrency, asking only for free slots (WRK-07)', async () => {
    const source = new FakeSource();
    source.push('a', 'b', 'c', 'd', 'e');
    const handler = new HangingHandler();
    startConsumer(source, handler.handle);

    await until(() => handler.started === 3);
    await sleep(30);
    expect(source.readCounts).toEqual([3]);

    handler.finishOne();
    await until(() => handler.started === 4);
    expect(source.readCounts).toEqual([3, 1]);
    expect(source.acked).toEqual(['m-a']);
    expect(handler.maxActive).toBe(3);
    source.fresh.length = 0;
    handler.finishAll();
  });

  it('Q2: a failing message is not acknowledged and does not disturb the others (WRK-11)', async () => {
    const source = new FakeSource();
    source.push('bad', 'good');
    const failure = Object.assign(new Error('boom'), { detail: 'row data' });
    const logger = startConsumer(source, (body) =>
      body === 'bad' ? Promise.reject(failure) : Promise.resolve(),
    );

    await until(() => source.acked.length === 1);

    expect(source.acked).toEqual(['m-good']);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const [fields] = logger.error.mock.calls[0]!;
    expect(fields).toMatchObject({
      message: 'bad',
      error: { message: 'boom' },
    });
    expect(JSON.stringify(fields)).not.toContain('row data');
  });

  it('Q3: a message delivered too many times is removed without being handled (WRK-11)', async () => {
    const source = new FakeSource();
    source.abandoned.push(
      { messageId: 'm1', body: 'last-try', deliveryCount: 5 },
      { messageId: 'm2', body: 'poison', deliveryCount: 6 },
    );
    const handle = vi.fn(() => Promise.resolve());
    const logger = startConsumer(source, handle);

    await until(() => source.acked.length === 2);

    expect(handle.mock.calls).toEqual([['last-try']]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'poison', delivery_count: 6 }),
      'poison message removed from the queue',
    );
  });

  it('Q4: during an outage it keeps the message, retries it, and takes nobody else’s messages', async () => {
    const source = new FakeSource();
    source.push('a');
    let down = true;
    const handle = vi.fn(() =>
      down ? Promise.reject(OUTAGE) : Promise.resolve(),
    );
    const logger = startConsumer(source, handle, { reclaimIntervalMs: 0 });

    await until(() => handle.mock.calls.length >= 2);
    const reclaimsDuringOutage = source.reclaims;
    await sleep(30);
    expect(source.reclaims).toBe(reclaimsDuringOutage);
    expect(source.acked).toEqual([]);
    // Một dòng log cho cả đợt, không phải mỗi lần thử một dòng (RES-03).
    expect(logger.error).toHaveBeenCalledTimes(1);

    down = false;
    await until(() => source.acked.length === 1);
    await until(() => source.reclaims > reclaimsDuringOutage);
  });

  it('Q4b: waits and reads again when the queue itself fails', async () => {
    const source = new FakeSource();
    source.readError = new Error('redis is down');
    const logger = startConsumer(source, () => Promise.resolve());
    await until(() => source.readCounts.length >= 2);
    expect(source.readCounts.length).toBeLessThanOrEqual(3);
    expect(logger.error).toHaveBeenCalledTimes(1);

    source.readError = null;
    source.push('a');
    await until(() => source.acked.length === 1);
  });

  it('Q4c: a failed acknowledgement is only logged', async () => {
    const source = new FakeSource();
    source.push('a', 'b');
    vi.spyOn(source, 'ack').mockRejectedValueOnce(new Error('redis is down'));
    const logger = startConsumer(source, () => Promise.resolve());

    await until(() => source.acked.length === 1);

    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('Q5: stop() waits for running messages and takes nothing more (WRK-04)', async () => {
    const source = new FakeSource();
    source.push('a', 'b');
    const handler = new HangingHandler();
    startConsumer(source, handler.handle, { concurrency: 2 });
    await until(() => handler.started === 2);

    let stopped = false;
    const stopping = consumer!.stop().then(() => (stopped = true));
    source.push('c');
    await sleep(30);
    expect(stopped).toBe(false);

    handler.finishAll();
    await stopping;
    expect(source.acked).toEqual(['m-a', 'm-b']);
    expect(handler.started).toBe(2);
  });

  it('Q5a: messages that arrive while stopping are still handled: they already left the queue', async () => {
    const source = new FakeSource();
    let deliver!: (messages: QueueMessage[]) => void;
    source.read = () => new Promise((resolve) => (deliver = resolve));
    startConsumer(source, () => Promise.resolve());
    await sleep(10);

    const stopping = consumer!.stop();
    deliver([{ messageId: 'm-late', body: 'late', deliveryCount: 1 }]);
    await stopping;

    expect(source.acked).toEqual(['m-late']);
  });

  it('Q5b: stop() during an outage lets the message go, unacknowledged', async () => {
    const source = new FakeSource();
    source.push('a');
    const handle = vi.fn(() => Promise.reject(OUTAGE));
    startConsumer(source, handle);
    await until(() => handle.mock.calls.length >= 1);

    await consumer!.stop();

    expect(source.acked).toEqual([]);
  });

  it('Q6: abandoned messages go first, on the first turn and then at every interval (DIS-05)', async () => {
    const source = new FakeSource();
    source.push('new');
    source.abandoned.push({ messageId: 'm0', body: 'old', deliveryCount: 2 });
    const handled: string[] = [];
    startConsumer(
      source,
      (body) => {
        handled.push(body);
        return Promise.resolve();
      },
      { reclaimIntervalMs: 40 },
    );

    await until(() => handled.length === 2);
    expect(handled).toEqual(['old', 'new']);
    const before = source.reclaims;
    const startedAt = performance.now();
    await sleep(100);
    // Máy bận thì `sleep` ngủ lâu hơn, nên số lượt phải tính theo thời gian đã trôi qua thật.
    const intervals = (performance.now() - startedAt) / 40;
    expect(source.reclaims - before).toBeGreaterThanOrEqual(1);
    expect(source.reclaims - before).toBeLessThanOrEqual(intervals + 1);
  });
});
