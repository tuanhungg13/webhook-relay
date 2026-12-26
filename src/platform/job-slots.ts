/** Trống ít nhất chừng này phần mới đi lấy thêm việc ngay. */
const REFILL_SHARE = 0.25;
/** Trống ít hơn thế thì chỉ đợi thêm tối đa chừng này rồi vẫn đi lấy: chỗ trống không được bỏ phí lâu. */
const REFILL_WAIT_MS = 20;

/**
 * Số chỗ chạy việc song song của một tiến trình (NODE-01), dùng chung cho mọi vòng lấy việc.
 *
 * Việc thường xong lẻ tẻ. Cứ trống một chỗ là đi lấy một việc thì tốn một câu SQL hay một lệnh Redis cho mỗi
 * việc; đợi trống một phần tư rồi mới lấy thì một lượt lấy được cả nắm.
 */
export class JobSlots {
  private readonly running = new Set<Promise<void>>();
  /** Đánh thức `waitForRoom`; null khi không ai đang chờ. */
  private wake: (() => void) | null = null;
  private refillTimer: NodeJS.Timeout | undefined;

  constructor(private readonly capacity: number) {}

  /** Số chỗ còn trống. */
  get free(): number {
    return this.capacity - this.running.size;
  }

  /** Cho `job` chiếm một chỗ tới khi nó xong. `job` không được ném lỗi. */
  occupy(job: Promise<void>): void {
    const slot = job.finally(() => {
      this.running.delete(slot);
      this.checkRoom();
    });
    this.running.add(slot);
  }

  /** Chờ tới lúc đáng đi lấy thêm việc; đang trống nhiều thì trả ngay. Mỗi lúc chỉ một bên được chờ. */
  waitForRoom(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = () => {
        this.wake = null;
        clearTimeout(this.refillTimer);
        this.refillTimer = undefined;
        resolve();
      };
      this.checkRoom();
    });
  }

  /** Chờ mọi việc đang chạy xong. */
  async drain(): Promise<void> {
    await Promise.all(this.running);
  }

  /** Trống đủ nhiều thì đánh thức ngay; trống ít thì hẹn giờ; hết chỗ thì để yên. */
  private checkRoom(): void {
    if (!this.wake || this.free === 0) return;
    if (this.free >= this.capacity * REFILL_SHARE) this.wake();
    else this.refillTimer ??= setTimeout(this.wake, REFILL_WAIT_MS);
  }
}
