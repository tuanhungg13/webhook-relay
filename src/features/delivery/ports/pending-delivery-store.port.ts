import type { Id } from '../../../core/id.js';
import type { Transaction } from '../../../platform/transaction.js';

/**
 * Port tạo delivery mới khi fan-out (hiện thực: `PostgresPendingDeliveryStore`). Tách khỏi
 * `DeliveryStore` của worker vì tiến trình khác dùng (ARCH-14).
 */
export interface PendingDeliveryStore {
  /** Thêm các delivery `pending`, chưa có attempt nào, trong transaction `tx` của bên gọi. */
  insertPending(deliveries: NewDeliveries, tx: Transaction): Promise<void>;
}

/** Các delivery mới của một sự kiện; `id` do use case sinh (DAT-01). */
export interface NewDeliveries {
  eventId: Id<'event'>;
  /** Giờ của sự kiện: vừa là giờ tạo, vừa là lúc được gửi lần đầu (gửi ngay). */
  createdAt: Date;
  /** Mỗi endpoint một delivery; không được rỗng. */
  targets: { id: Id<'delivery'>; endpointId: Id<'endpoint'> }[];
}
