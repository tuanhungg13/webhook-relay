import { maxExpiredInBatch } from './claim-batch.js';

describe('maxExpiredInBatch', () => {
  it.each([
    [1, 1],
    [2, 1],
    [5, 3],
    [200, 100],
  ])('a batch of %i takes at most %i expired leases', (limit, expected) => {
    expect(maxExpiredInBatch(limit)).toBe(expected);
  });
});
