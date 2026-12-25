import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Ngủ `ms` mili giây, tỉnh ngay khi `signal` bị hủy (tiến trình đang dừng). Không bao giờ ném lỗi:
 * bên gọi tự nhìn `signal.aborted` để biết có phải dừng không.
 */
export async function sleepUnlessStopped(
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    // Chỉ có một lý do lỗi: `signal` bị hủy, tức là được gọi dậy sớm.
  }
}
