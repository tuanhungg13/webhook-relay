import type { Id } from '../../src/core/id.js';
import type {
  AttemptRecord,
  DeliveryDetail,
  DeliveryListQuery,
  DeliveryQueryStore,
  DeliverySummary,
} from '../../src/features/delivery/ports/delivery-query-store.port.js';

/** Một attempt đã lưu kèm delivery nó thuộc về. */
export interface StoredAttempt {
  deliveryId: Id<'delivery'>;
  attempt: AttemptRecord;
}

/**
 * Bản giả của `DeliveryQueryStore` lưu trong bộ nhớ. Chạy qua cùng bộ contract test với bản
 * Postgres (ARCH-21). Test dựng dữ liệu bằng cách đẩy thẳng vào các mảng/map công khai; app của
 * delivery suy ra qua endpoint, như bảng `deliveries` không có cột `app_id`.
 */
export class InMemoryDeliveryQueryStore implements DeliveryQueryStore {
  /**
   * Endpoint → app sở hữu. Sự kiện và endpoint của một delivery luôn cùng app (fan-out chỉ trong
   * app), nên biết app của endpoint là đủ kiểm cả bộ lọc `eventId`.
   */
  readonly endpointApps = new Map<Id<'endpoint'>, Id<'app'>>();
  /** Mọi delivery, không theo thứ tự nào. */
  readonly deliveries: DeliverySummary[] = [];
  /** Mọi attempt, không theo thứ tự nào. */
  readonly attempts: StoredAttempt[] = [];

  /** Delivery của app kèm attempt theo `attemptNumber`; luôn trả bản sao như Postgres. */
  findById(
    appId: Id<'app'>,
    id: Id<'delivery'>,
  ): Promise<DeliveryDetail | null> {
    const found = this.ofApp(appId).find((d) => d.id === id);
    if (!found) return Promise.resolve(null);
    const attempts = this.attempts
      .filter((a) => a.deliveryId === id)
      .map((a) => a.attempt)
      .sort((a, b) => a.attemptNumber - b.attemptNumber);
    return Promise.resolve(structuredClone({ ...found, attempts }));
  }

  /** Lọc AND theo mọi điều kiện, mới nhất trước; cursor phải là delivery của app. */
  list(
    appId: Id<'app'>,
    query: DeliveryListQuery,
  ): Promise<DeliverySummary[] | 'invalid_cursor'> {
    const ofApp = this.ofApp(appId);
    const cursor = query.afterId
      ? ofApp.find((d) => d.id === query.afterId)
      : undefined;
    if (query.afterId && !cursor) return Promise.resolve('invalid_cursor');
    const found = ofApp
      .filter(
        (d) =>
          (query.endpointId === undefined ||
            d.endpointId === query.endpointId) &&
          (query.eventId === undefined || d.eventId === query.eventId) &&
          (query.status === undefined || d.status === query.status) &&
          (query.failedReason === undefined ||
            d.failedReason === query.failedReason) &&
          (!cursor || isBefore(d, cursor)),
      )
      .sort((a, b) => (isBefore(a, b) ? 1 : -1))
      .slice(0, query.limit);
    return Promise.resolve(structuredClone(found));
  }

  /** Các delivery có endpoint thuộc app `appId` (API-04). */
  private ofApp(appId: Id<'app'>): DeliverySummary[] {
    return this.deliveries.filter(
      (d) => this.endpointApps.get(d.endpointId) === appId,
    );
  }
}

/**
 * `a` cũ hơn `b` theo (thời gian tạo, ID): đúng thứ tự `ORDER BY created_at, id` của Postgres.
 * So chuỗi TypeID được vì bảng chữ base32 xếp đúng thứ tự giá trị.
 */
function isBefore(a: DeliverySummary, b: DeliverySummary): boolean {
  const byTime = a.createdAt.getTime() - b.createdAt.getTime();
  return byTime !== 0 ? byTime < 0 : a.id < b.id;
}
