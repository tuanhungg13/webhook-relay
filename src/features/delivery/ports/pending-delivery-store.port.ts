import type { Id } from '../../../core/id.js';
import type { TransactionStep } from '../../../platform/transaction.js';

/**
 * Port tạo delivery mới khi fan-out (hiện thực: `PostgresPendingDeliveryStore`). Tách khỏi
 * `DeliveryStore` của worker vì tiến trình khác dùng (ARCH-14).
 */
export interface PendingDeliveryStore {
  /**
   * Thêm các delivery `pending`, chưa có attempt nào, rồi chạy `onCreated`, tất cả trong một
   * transaction. `onCreated` ném lỗi thì hủy hết và ném tiếp lỗi đó.
   *
   * Cặp (sự kiện, endpoint) đã có delivery thì bỏ qua, nên gọi lặp không tạo thêm (DIS-02).
   */
  createPending(
    deliveries: NewDeliveries,
    onCreated: TransactionStep,
  ): Promise<void>;
}

/** Các delivery mới của một sự kiện; `id` do use case sinh (DAT-01). */
export interface NewDeliveries {
  eventId: Id<'event'>;
  /** Lúc fan-out: vừa là giờ tạo, vừa là lúc được gửi lần đầu (gửi ngay). */
  createdAt: Date;
  /** Mỗi endpoint một delivery; rỗng khi không endpoint nào khớp. */
  targets: { id: Id<'delivery'>; endpointId: Id<'endpoint'> }[];
}
