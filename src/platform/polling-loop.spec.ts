import { setTimeout as sleep } from 'node:timers/promises';
import { PollingLoop, type PollOutcome } from './polling-loop.js';

let loop: PollingLoop | undefined;
afterEach(async () => {
  await loop?.stop();
  loop = undefined;
});

/** Chạy vòng lặp với `step`, nghỉ `idleMs` khi hết việc. */
function startLoop(step: () => Promise<PollOutcome>, idleMs: number) {
  const logger = { error: vi.fn() };
  loop = new PollingLoop(step, { idleMs, logger });
  loop.start();
  return logger;
}

describe('PollingLoop', () => {
  it('runs again at once while there is more work, then rests (REL-01, SCH-02)', async () => {
    const outcomes: PollOutcome[] = ['more', 'more', 'idle'];
    const step = vi.fn(() => Promise.resolve(outcomes.shift() ?? 'idle'));
    startLoop(step, 60_000);

    await sleep(50);

    expect(step).toHaveBeenCalledTimes(3);
  });

  it('keeps going after a failure, waiting longer each time instead of spinning (RES-02)', async () => {
    const step = vi.fn(() => Promise.reject(new Error('redis is down')));
    const logger = startLoop(step, 1);

    await sleep(400);

    // Chờ 50–100, 100–200, 200–400 ms...: trong 400 ms chạy được 3 tới 4 lượt, không phải hàng trăm.
    expect(step.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(step.mock.calls.length).toBeLessThanOrEqual(4);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('stop() wakes a resting loop, but waits for a running step (WRK-04)', async () => {
    startLoop(() => Promise.resolve('idle'), 60_000);
    await sleep(10);
    const startedAt = performance.now();
    await loop!.stop();
    expect(performance.now() - startedAt).toBeLessThan(100);

    let finishStep!: () => void;
    let finished = false;
    startLoop(async () => {
      await new Promise<void>((resolve) => (finishStep = resolve));
      finished = true;
      return 'more';
    }, 1);
    await sleep(10);
    const stopping = loop!.stop();
    finishStep();
    await stopping;
    expect(finished).toBe(true);
  });
});
