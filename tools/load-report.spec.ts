import { judge, percentile, type StepResult } from './load-report.js';

/** Một mức tải chạy tốt; mỗi ca chỉ đổi đúng thứ nó kiểm. */
const GOOD: StepResult = {
  rate: 1_000,
  acceptedPerSecond: 1_000,
  deliveredPerSecond: 2_000,
  apiP99Ms: 120,
  p50Ms: 400,
  p99Ms: 1_100,
  backlogSeconds: 0.2,
  requests: 1_000,
  lateRequests: 0,
  receiverBusy: 0.5,
  refused: {},
  missing: 0,
  stillDelivering: false,
  badSignatures: 0,
};

describe('judge', () => {
  it.each([
    ['everything within limits', {}, 'held'],
    ['exactly at every limit', { p99Ms: 2_000, backlogSeconds: 1 }, 'held'],
    ['p99 above two seconds', { p99Ms: 2_001 }, 'overloaded'],
    ['work piling up', { backlogSeconds: 1.1 }, 'overloaded'],
    ['refused requests', { refused: { '429': 1 } }, 'overloaded'],
    [
      'webhooks still arriving when the wait ends',
      { missing: 500, stillDelivering: true },
      'overloaded',
    ],
    ['a generator behind schedule', { lateRequests: 20 }, 'invalid'],
    ['a receiver near its limit', { receiverBusy: 0.95 }, 'invalid'],
    ['a lost webhook', { missing: 1 }, 'broken'],
    ['a bad signature', { badSignatures: 1 }, 'broken'],
  ] as const)('LR1: %s', (_, change, verdict) => {
    expect(judge({ ...GOOD, ...change }).verdict).toBe(verdict);
  });

  it('LR2: a lost webhook counts even when the measurement is invalid', () => {
    const { verdict } = judge({ ...GOOD, missing: 1, receiverBusy: 0.99 });
    expect(verdict).toBe('broken');
  });

  it('LR3: an invalid measurement says so before it blames the system', () => {
    const result = judge({ ...GOOD, receiverBusy: 0.95, p99Ms: 9_000 });
    expect(result.verdict).toBe('invalid');
    expect(result.reasons).toHaveLength(1);
    expect(result.reasons[0]).toContain('95%');
  });

  it('LR4: gives every reason of the verdict', () => {
    const { reasons } = judge({ ...GOOD, p99Ms: 5_000, refused: { '503': 7 } });
    expect(reasons).toHaveLength(2);
    expect(reasons.join()).toContain('503 × 7');
  });
});

describe('percentile', () => {
  it('LR5: takes the smallest value that covers the given share', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(percentile(hundred, 0.5)).toBe(50);
    expect(percentile(hundred, 0.99)).toBe(99);
    expect(percentile([7], 0.99)).toBe(7);
  });

  it('LR6: has no value without samples, and leaves its input alone', () => {
    expect(percentile([], 0.99)).toBeNaN();
    const values = [3, 1, 2];
    percentile(values, 0.5);
    expect(values).toEqual([3, 1, 2]);
  });

  it('LR7: no samples at all can never pass as a held rate', () => {
    expect(judge({ ...GOOD, p99Ms: NaN }).verdict).toBe('overloaded');
  });
});
