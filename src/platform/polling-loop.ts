import type { Logger } from './logger.js';
import { backoffDelayMs, OutageLog } from './outage.js';
import { sleepUnlessStopped } from './sleep.js';

/** Kết quả một lượt: `more` là còn việc nên chạy tiếp ngay, `idle` là hết việc nên nghỉ. */
export type PollOutcome = 'more' | 'idle';

/** Cấu hình của vòng hẹn giờ. */
export interface PollingLoopOptions {
  /** Nghỉ bao lâu khi hết việc. */
  idleMs: number;
  logger: Pick<Logger, 'error'>;
}

/**
 * Vòng hẹn giờ dùng chung cho các tiến trình chạy theo nhịp (relay, reconciler): chạy `step`, còn
 * việc thì chạy tiếp ngay, hết việc thì nghỉ `idleMs`.
 *
 * `step` ném lỗi (vd Redis chết) thì chờ tăng dần rồi thử lại, không làm chết tiến trình (RES-02).
 * Mỗi lúc chỉ có một lượt chạy.
 */
export class PollingLoop {
  private readonly stopping = new AbortController();
  private readonly outage: OutageLog;
  private loopDone: Promise<void> = Promise.resolve();

  constructor(
    private readonly step: () => Promise<PollOutcome>,
    private readonly options: PollingLoopOptions,
  ) {
    this.outage = new OutageLog(options.logger, 'polling failed, retrying');
  }

  /** Bắt đầu vòng lặp (chạy nền, không chờ). */
  start(): void {
    this.loopDone = this.run();
  }

  /** Dừng êm: thôi nghỉ, chờ lượt đang chạy xong (WRK-04). */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loopDone;
  }

  /** Thân vòng lặp: chạy `step` nối tiếp nhau tới khi được bảo dừng; không bao giờ ném lỗi. */
  private async run(): Promise<void> {
    const { signal } = this.stopping;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const outcome = await this.step();
        failures = 0;
        if (outcome === 'idle') {
          await sleepUnlessStopped(this.options.idleMs, signal);
        }
      } catch (error) {
        this.outage.failed(error);
        await sleepUnlessStopped(backoffDelayMs(++failures), signal);
      }
    }
  }
}
