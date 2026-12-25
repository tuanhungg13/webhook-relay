import type { Id } from '../../src/core/id.js';
import type {
  AttemptRecord,
  DeliverySummary,
} from '../../src/features/delivery/domain/delivery.js';
import type {
  DeliveryListQuery,
  DeliveryPosition,
  DeliveryQueryStore,
} from '../../src/features/delivery/ports/delivery-query-store.port.js';
import type {
  NewDeliveries,
  PendingDeliveryStore,
} from '../../src/features/delivery/ports/pending-delivery-store.port.js';
import type {
  EventDeliveryReader,
  EventDelivery,
} from '../../src/features/ingestion/contract/ingestion.contract.js';

import type { TransactionStep } from '../../src/platform/transaction.js';
import { FAKE_TX } from './fake-transaction.js';

/** Một attempt đã lưu kèm delivery nó thuộc về. */
export interface StoredAttempt {
  deliveryId: Id<'delivery'>;
  attempt: AttemptRecord;
}

/**
 * Bản giả lưu trong bộ nhớ của phần tạo và đọc delivery (`PendingDeliveryStore`,
 * `DeliveryQueryStore`, contract `EventDeliveryReader`). Chạy qua cùng bộ contract test với bản
 * Postgres (ARCH-21). Test dựng dữ liệu bằng cách đẩy thẳng vào các mảng công khai. Không biết
 * delivery thuộc app nào, y như bảng `deliveries`.
 */
export class InMemoryDeliveryQueryStore
  implements DeliveryQueryStore, PendingDeliveryStore, EventDeliveryReader
{
  /** Mọi delivery, không theo thứ tự nào. */
  readonly deliveries: DeliverySummary[] = [];
  /** Mọi attempt, không theo thứ tự nào. */
  readonly attempts: StoredAttempt[] = [];

  /**
   * Thêm các delivery `pending` đến hạn ngay lúc tạo, bỏ qua cặp (sự kiện, endpoint) đã có. Bộ nhớ
   * không hủy được, nên `onCreated` chạy TRƯỚC khi ghi: nó ném lỗi thì chưa có gì được lưu.
   */
  async createPending(
    { eventId, createdAt, targets }: NewDeliveries,
    onCreated: TransactionStep,
  ): Promise<void> {
    await onCreated(FAKE_TX);
    for (const { id, endpointId } of targets) {
      const exists = this.deliveries.some(
        (d) => d.eventId === eventId && d.endpointId === endpointId,
      );
      if (exists) continue;
      this.deliveries.push({
        id,
        eventId,
        endpointId,
        status: 'pending',
        failedReason: null,
        attemptCount: 0,
        nextAttemptAt: createdAt,
        lastError: null,
        createdAt,
        updatedAt: createdAt,
      });
    }
  }

  /** Delivery theo ID; luôn trả bản sao như Postgres. */
  findById(id: Id<'delivery'>): Promise<DeliverySummary | null> {
    const found = this.deliveries.find((d) => d.id === id);
    return Promise.resolve(found ? structuredClone(found) : null);
  }

  /** Attempt của delivery, theo `attemptNumber`. */
  listAttempts(id: Id<'delivery'>): Promise<AttemptRecord[]> {
    const found = this.attempts
      .filter((a) => a.deliveryId === id)
      .map((a) => a.attempt)
      .sort((a, b) => a.attemptNumber - b.attemptNumber);
    return Promise.resolve(structuredClone(found));
  }

  /** Lọc AND theo mọi điều kiện, mới nhất trước. */
  list(query: DeliveryListQuery): Promise<DeliverySummary[]> {
    const { after } = query;
    const found = this.deliveries
      .filter(
        (d) =>
          (query.endpointId === undefined ||
            d.endpointId === query.endpointId) &&
          (query.eventId === undefined || d.eventId === query.eventId) &&
          (query.status === undefined || d.status === query.status) &&
          (query.failedReason === undefined ||
            d.failedReason === query.failedReason) &&
          (!after || isBefore(d, after)),
      )
      .sort((a, b) => (isBefore(a, b) ? 1 : -1))
      .slice(0, query.limit);
    return Promise.resolve(structuredClone(found));
  }

  /** Delivery tóm tắt của sự kiện, cũ nhất trước. */
  listByEvent(eventId: Id<'event'>): Promise<EventDelivery[]> {
    const found = this.deliveries
      .filter((d) => d.eventId === eventId)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ id, endpointId, status, attemptCount }) => ({
        id,
        endpointId,
        status,
        attemptCount,
      }));
    return Promise.resolve(found);
  }
}

/**
 * `a` cũ hơn `b` theo (thời gian tạo, ID): đúng thứ tự `ORDER BY created_at, id` của Postgres.
 * So chuỗi TypeID được vì bảng chữ base32 xếp đúng thứ tự giá trị.
 */
function isBefore(a: DeliveryPosition, b: DeliveryPosition): boolean {
  const byTime = a.createdAt.getTime() - b.createdAt.getTime();
  return byTime !== 0 ? byTime < 0 : a.id < b.id;
}
