import type { Id } from '../../../core/id.js';
import type {
  AttemptRecord,
  DeliveryFailedReason,
  DeliveryScope,
  DeliveryStatus,
  DeliverySummary,
} from '../domain/delivery.js';

/**
 * Port đọc delivery cho App. Bản thật: `PostgresDeliveryQueryStore`.
 *
 * Tách khỏi `DeliveryStore` của worker: hai tiến trình dùng hai việc khác nhau, worker không cần
 * hàm đọc cho App.
 *
 * CẨN THẬN: bảng `deliveries` không biết delivery thuộc app nào, nên các hàm ở đây KHÔNG kiểm
 * app. Use case KHÔNG gọi thẳng port này mà đi qua `OwnedDeliveries`, nơi quyền được kiểm (API-04,
 * ARCH-18).
 */
export interface DeliveryQueryStore {
  /** Đọc một delivery, chưa kèm attempt; không có → null. */
  findById(id: Id<'delivery'>): Promise<DeliverySummary | null>;

  /** Các attempt của delivery, cũ nhất trước (theo `attemptNumber`); chưa có thì `[]`. */
  listAttempts(id: Id<'delivery'>): Promise<AttemptRecord[]>;

  /** Danh sách mới nhất trước (thời gian tạo giảm dần, ID giảm dần). */
  list(query: DeliveryListQuery): Promise<DeliverySummary[]>;
}

/** Điều kiện lấy danh sách: phạm vi và các trường lọc ghép với nhau bằng phép AND. */
export type DeliveryListQuery = DeliveryScope & {
  status?: DeliveryStatus;
  failedReason?: DeliveryFailedReason;
  /** Chỉ lấy delivery cũ hơn vị trí này (trang sau); không có thì lấy từ đầu. */
  after?: DeliveryPosition;
  limit: number;
};

/** Vị trí của một delivery trong danh sách: xếp theo thời gian tạo, trùng giờ thì theo ID. */
export type DeliveryPosition = Pick<DeliverySummary, 'id' | 'createdAt'>;
