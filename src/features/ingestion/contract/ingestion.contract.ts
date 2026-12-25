import type { Id } from '../../../core/id.js';
import type { Transaction } from '../../../platform/transaction.js';

/**
 * Contract của module ingestion (ARCH-12). Các bảng `events`, `idempotency_keys`, `outbox` chỉ
 * module này được đọc/ghi (ARCH-16). Có hai loại interface:
 *
 * - Module này LÀM, module khác gọi: `EventContentReader`, `EventOwnership`, `EventRouteReader`,
 *   `EventDispatchMarker`.
 * - Module này GỌI, module khác làm: `EventDeliveryReader`. Khai báo ở đây để ingestion không phải
 *   import delivery; nếu import thì hai module phụ thuộc vòng vào nhau.
 */

/** Nội dung một sự kiện, đủ để dựng body webhook. */
export interface EventContent {
  id: Id<'event'>;
  type: string;
  createdAt: Date;
  payload: unknown;
}

/** Đọc nội dung sự kiện. */
export interface EventContentReader {
  /** Nội dung sự kiện `id`; `null` nếu không tồn tại. */
  findContent(id: Id<'event'>): Promise<EventContent | null>;
}

/** Kiểm quyền sở hữu, để module khác không lộ dữ liệu của app này cho app kia (API-04). */
export interface EventOwnership {
  /** Sự kiện `id` có thuộc app `appId` không; không tồn tại → `false`. */
  eventBelongsToApp(appId: Id<'app'>, id: Id<'event'>): Promise<boolean>;
}

/** Phần của sự kiện đủ để quyết định gửi tới đâu. */
export interface EventRoute {
  appId: Id<'app'>;
  customerId: string;
  type: string;
}

/** Đọc sự kiện để tìm endpoint nhận nó. */
export interface EventRouteReader {
  /**
   * Sự kiện `id` thuộc app, customer, loại nào; `null` nếu không còn. Không đọc payload (tới 256 KiB)
   * vì fan-out không cần.
   */
  findRoute(id: Id<'event'>): Promise<EventRoute | null>;
}

/** Ghi nhận sự kiện đã được fan-out. */
export interface EventDispatchMarker {
  /**
   * Đánh dấu đã fan-out lúc `at`, trong transaction `tx` của bên gọi: có delivery là có dấu, không bao
   * giờ có cái này mà thiếu cái kia. Đã đánh dấu rồi thì giữ mốc cũ.
   */
  markDispatched(id: Id<'event'>, at: Date, tx: Transaction): Promise<void>;
}

/**
 * Trạng thái delivery mà chi tiết sự kiện hiện ra (spec 05). Khai ở đây chứ không lấy từ module
 * delivery, để hai module không phụ thuộc vòng. Delivery thêm trạng thái mới mà quên ở đây thì
 * TypeScript báo lỗi ngay chỗ module đó hiện thực `EventDeliveryReader`.
 */
export type EventDeliveryStatus =
  'pending' | 'in_flight' | 'succeeded' | 'failed';

/** Một delivery tóm tắt hiện trong chi tiết sự kiện (spec 05). */
export interface EventDelivery {
  id: Id<'delivery'>;
  endpointId: Id<'endpoint'>;
  status: EventDeliveryStatus;
  /** Số attempt đã ghi trong chu kỳ hiện tại; replay thì đếm lại từ 0. */
  attemptCount: number;
}

/** Hỏi các delivery của một sự kiện. Module delivery hiện thực interface này. */
export interface EventDeliveryReader {
  /**
   * Delivery của sự kiện `eventId`, cũ nhất trước; chưa có thì `[]`. Không kiểm app: bên gọi phải
   * kiểm sự kiện thuộc app trước khi hỏi (API-04).
   */
  listByEvent(eventId: Id<'event'>): Promise<EventDelivery[]>;
}
