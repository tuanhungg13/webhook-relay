import { JobSlots } from './job-slots.js';

/** Một việc treo tới khi gọi `finish`. */
function hangingJob() {
  let finish!: () => void;
  const job = new Promise<void>((resolve) => (finish = resolve));
  return { job, finish };
}

/** `slots.waitForRoom()` đã xong chưa, xét sau khi mọi việc đang chờ trong microtask chạy hết. */
function watch(slots: JobSlots) {
  const state = { ready: false };
  void slots.waitForRoom().then(() => (state.ready = true));
  return state;
}

/** Chiếm đủ `count` chỗ, trả hàm kết thúc từng việc. */
function fill(slots: JobSlots, count: number) {
  return Array.from({ length: count }, () => {
    const { job, finish } = hangingJob();
    slots.occupy(job);
    return finish;
  });
}

describe('JobSlots', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('has room at once when idle, and none when full', async () => {
    const slots = new JobSlots(8);
    const idle = watch(slots);
    await vi.advanceTimersByTimeAsync(0);
    expect(idle.ready).toBe(true);

    fill(slots, 8);
    expect(slots.free).toBe(0);
    const full = watch(slots);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(full.ready).toBe(false);
  });

  it('waits for a quarter to be free, so that one trip brings several jobs', async () => {
    const slots = new JobSlots(8);
    const [first, second] = fill(slots, 8);
    const room = watch(slots);
    first!();
    await vi.advanceTimersByTimeAsync(5);
    expect(room.ready).toBe(false);
    second!();
    await vi.advanceTimersByTimeAsync(0);
    expect(room.ready).toBe(true);
    expect(slots.free).toBe(2);
  });

  it('gives up waiting after 20 ms: slow jobs must not leave the free slots unused', async () => {
    const slots = new JobSlots(8);
    const [first] = fill(slots, 8);
    const room = watch(slots);
    first!();
    await vi.advanceTimersByTimeAsync(19);
    expect(room.ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(room.ready).toBe(true);
  });

  it('drain() waits for every running job', async () => {
    const slots = new JobSlots(2);
    const [first, second] = fill(slots, 2);
    let drained = false;
    void slots.drain().then(() => (drained = true));
    first!();
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    second!();
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(true);
  });
});
