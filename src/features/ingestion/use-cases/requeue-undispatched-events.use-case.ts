import type { Clock } from '../../../platform/clock.js';
import type { EventQueue } from '../ports/event-queue.port.js';
import type { UndispatchedEventStore } from '../ports/undispatched-event-store.port.js';

/** Số sự kiện tối đa đẩy lại mỗi lượt (spec 08, Reconciler). */
const BATCH_SIZE = 1_000;

/**
 * Use case R2b: đẩy lại sự kiện bị lạc. Chuyện này xảy ra khi Redis mất dữ liệu sau khi relay đã xóa
 * dòng outbox nhưng trước khi dispatcher kịp xử lý: không còn ai nhớ tới sự kiện, trừ `dispatched_at`
 * vẫn rỗng.
 */
export class RequeueUndispatchedEvents {
  constructor(
    private readonly store: UndispatchedEventStore,
    private readonly queue: EventQueue,
    private readonly clock: Clock,
    /** Chưa fan-out quá chừng này mới coi là bị lạc (`RECONCILE_STALE_AFTER`). */
    private readonly staleAfterMs: number,
  ) {}

  /**
   * Đẩy lại một lô. Ghi dấu TRƯỚC khi đẩy: đẩy lỗi thì sự kiện chờ thêm một khoảng nữa mới được thử
   * lại, chậm hơn nhưng không mất.
   */
  async execute(): Promise<{ requeued: number; full: boolean }> {
    const now = this.clock.now();
    const ids = await this.store.markRequeued({
      now,
      staleBefore: new Date(now.getTime() - this.staleAfterMs),
      limit: BATCH_SIZE,
    });
    if (ids.length > 0) await this.queue.publish(ids);
    return { requeued: ids.length, full: ids.length === BATCH_SIZE };
  }
}
