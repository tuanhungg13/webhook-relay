import type { Id } from '../../../core/id.js';
import type { Transaction } from '../../../platform/transaction.js';

/**
 * Contract của module ingestion (ARCH-12). Các bảng `events`, `idempotency_keys`, `outbox` chỉ
 * module này được đọc/ghi (ARCH-16). Có hai loại interface:
 *
 * - Module này LÀM, module khác gọi: `EventContentReader`, `EventOwnership`.
 * - Module này GỌI, module khác làm: `EventAcceptedHandler`, `EventDeliveryReader`. Khai báo ở đây
 *   để ingestion không phải import delivery; nếu import thì hai module phụ thuộc vòng vào nhau.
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

/** Sự kiện vừa được nhận, đủ để quyết định gửi tới đâu (không kèm payload). */
export interface AcceptedEvent {
  id: Id<'event'>;
  appId: Id<'app'>;
  customerId: string;
  type: string;
  createdAt: Date;
}

/**
 * Bên xử lý tiếp sau khi một sự kiện mới được lưu (giai đoạn 1: tạo delivery). Module delivery
 * hiện thực interface này.
 */
export interface EventAcceptedHandler {
  /**
   * Chạy TRONG transaction nhận sự kiện: ném lỗi thì sự kiện và khóa idempotency cũng bị hủy, nên
   * không bao giờ có sự kiện đã nhận mà mất phần xử lý tiếp (ING-02).
   */
  onEventAccepted(event: AcceptedEvent, tx: Transaction): Promise<void>;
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
