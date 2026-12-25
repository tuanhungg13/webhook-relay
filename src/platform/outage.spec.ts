import { backoffDelayMs, OutageLog } from './outage.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('backoffDelayMs (RES-02)', () => {
  it('starts at 100ms, doubles, and never exceeds 5s', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect([1, 2, 3, 6, 7, 50].map(backoffDelayMs)).toEqual([
      100, 200, 400, 3_200, 5_000, 5_000,
    ]);
  });

  it('jitter shortens the delay by at most half', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    expect(backoffDelayMs(1)).toBe(50);
    expect(backoffDelayMs(50)).toBe(2_500);
  });
});

describe('OutageLog (RES-03)', () => {
  it('logs the first failure at once, then at most one line per 30s with the number skipped', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const logger = { error: vi.fn() };
    const outage = new OutageLog(logger, 'redis is down');
    const failure = Object.assign(new Error('boom'), {
      code: 'ECONNREFUSED',
      detail: 'secret row',
    });

    outage.failed(failure, { queue: 'q' });
    outage.failed(failure);
    vi.advanceTimersByTime(29_999);
    outage.failed(failure);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenLastCalledWith(
      {
        queue: 'q',
        error: { code: 'ECONNREFUSED', message: 'boom' },
        skipped: 0,
      },
      'redis is down',
    );

    vi.advanceTimersByTime(1);
    outage.failed(failure);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error.mock.calls[1]![0]).toMatchObject({ skipped: 2 });
  });
});
