import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { ApiError } from '../../../platform/http/api-error.js';
import { RequestGate } from './request-gate.js';

/** 1 KiB. */
const KB = 1024;
/** Chỗ tối thiểu mà một request có body chiếm. */
const SMALL = 8 * KB;

/** Request khai body dài `bytes` (bỏ trống: gửi từng khúc, không biết trước độ dài). */
const requestOf = (bytes?: number) =>
  ({
    headers:
      bytes === undefined
        ? { 'transfer-encoding': 'chunked' }
        : { 'content-length': String(bytes) },
  }) as unknown as Request;

/** Phản hồi giả; `close()` là lúc request kết thúc, dù xong hay bị ngắt. */
function openResponse() {
  const emitter = new EventEmitter();
  return {
    response: emitter as unknown as Response,
    close: () => emitter.emit('close'),
  };
}

/** Mã lỗi mà `run` ném ra, null nếu không ném. */
function refusal(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    return error.code;
  }
}

describe('RequestGate (BP-04)', () => {
  it('counts a small body as 8 KiB, and frees the room when the response closes', () => {
    const gate = new RequestGate({
      budgetBytes: 2 * SMALL,
      maxBodyBytes: 256 * KB,
    });
    const enter = (r = openResponse()) => {
      const entered = gate.tryEnter(requestOf(10), r.response);
      return { entered, close: r.close };
    };
    const first = enter();
    expect([first.entered, enter().entered]).toEqual([true, true]);
    expect(enter().entered).toBe(false);
    first.close();
    expect(enter().entered).toBe(true);
    expect(enter().entered).toBe(false);
  });

  it('counts a large body by its declared length, an undeclared or absurd one as the maximum', () => {
    for (const [bytes, weight] of [
      [100 * KB, 100 * KB],
      [undefined, 256 * KB],
      [10_000 * KB, 256 * KB],
    ] as const) {
      const fits = new RequestGate({
        budgetBytes: weight,
        maxBodyBytes: 256 * KB,
      });
      const tight = new RequestGate({
        budgetBytes: weight - 1,
        maxBodyBytes: 256 * KB,
      });
      const enter = (gate: RequestGate) =>
        gate.tryEnter(requestOf(bytes), openResponse().response);
      expect(enter(fits)).toBe(true);
      expect(enter(tight)).toBe(false);
    }
  });

  it('gives one app at most half of the budget, leaving room for the others', () => {
    const gate = new RequestGate({
      budgetBytes: 4 * SMALL,
      maxBodyBytes: 64 * KB,
    });
    const enter = (app: string, r = openResponse()) => {
      const code = refusal(() => gate.enterApp(app, requestOf(10), r.response));
      return { code, close: r.close };
    };
    const first = enter('a');
    expect(enter('a').code).toBeNull();
    expect(enter('a').code).toBe('too_many_requests');
    expect(enter('b').code).toBeNull();
    first.close();
    expect(enter('a').code).toBeNull();
    expect(enter('a').code).toBe('too_many_requests');
  });
});
