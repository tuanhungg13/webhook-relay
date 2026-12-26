import { errorFields, type Logger } from './logger.js';

/** Chờ sau lần lỗi đầu tiên khi database hay Redis chết (RES-02). */
const FIRST_DELAY_MS = 100;
/** Trần thời gian chờ giữa hai lần thử (RES-02). */
const MAX_DELAY_MS = 5_000;
/** Jitter: thời gian chờ thật nằm trong 50–100% mức tính được, để nhiều tiến trình không thử cùng lúc. */
const JITTER_SPAN = 0.5;
/** Phụ thuộc còn chết thì tối đa chừng này mới log một dòng (RES-03). */
const LOG_INTERVAL_MS = 30_000;

/**
 * Thời gian chờ trước lần thử kế tiếp sau `failures` lần lỗi liên tiếp (từ 1): 100 ms rồi nhân đôi
 * mỗi lần, không quá 5 giây (RES-02).
 */
export function backoffDelayMs(failures: number): number {
  const full = Math.min(FIRST_DELAY_MS * 2 ** (failures - 1), MAX_DELAY_MS);
  return Math.round(full * (1 - JITTER_SPAN * Math.random()));
}

/**
 * Log lỗi lặp lại của một phụ thuộc đang chết: dòng đầu tiên log ngay, sau đó tối đa 30 giây một
 * dòng kèm số lần lỗi đã bị gộp (RES-03). Không có nó, Redis chết một phút là hàng nghìn dòng giống hệt.
 */
export class OutageLog {
  private lastLoggedAt = -Infinity;
  /** Số lần lỗi chưa được log kể từ dòng gần nhất. */
  private skipped = 0;

  constructor(
    private readonly logger: Pick<Logger, 'error'>,
    private readonly message: string,
  ) {}

  /** Báo một lần lỗi; `fields` là ngữ cảnh kèm theo dòng log. */
  failed(error: unknown, fields: Record<string, unknown> = {}): void {
    const now = performance.now();
    if (now - this.lastLoggedAt < LOG_INTERVAL_MS) {
      this.skipped++;
      return;
    }
    this.logger.error(
      { ...fields, error: errorFields(error), skipped: this.skipped },
      this.message,
    );
    this.lastLoggedAt = now;
    this.skipped = 0;
  }
}
