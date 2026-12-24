import type {
  AttemptErrorLabel,
  DeliveryFailedReason,
  DeliveryStatus,
} from '../../../core/delivery-state.js';
import type { Id } from '../../../core/id.js';

/**
 * Một delivery như App được xem (spec 05, mục Delivery). Không có trường vận hành nội bộ
 * (`lease_until`, `lease_token`, `gate_blocked_count`, `traceparent`): `lease_token` là mã giữ
 * quyền của worker, lộ ra là sai (WRK-09).
 *
 * `nextAttemptAt` là đúng giá trị trong database; luật "chỉ hiện khi `pending`" nằm ở view.
 */
export interface DeliverySummary {
  id: Id<'delivery'>;
  eventId: Id<'event'>;
  endpointId: Id<'endpoint'>;
  status: DeliveryStatus;
  /** Chỉ có khi `failed` (CHECK `deliveries_failed_reason_iff_failed` của schema). */
  failedReason: DeliveryFailedReason | null;
  attemptCount: number;
  nextAttemptAt: Date;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Một lần gửi của delivery (spec 04, bảng Attempt). Có đúng một trong hai: `httpStatus` (đích đã
 * trả lời) hoặc `error` (không có phản hồi HTTP).
 */
export interface AttemptRecord {
  id: Id<'attempt'>;
  attemptNumber: number;
  startedAt: Date;
  durationMs: number;
  httpStatus: number | null;
  responseSnippet: string | null;
  error: AttemptErrorLabel | null;
}

/** Delivery kèm mọi attempt, cũ nhất trước (theo `attemptNumber`). */
export interface DeliveryDetail extends DeliverySummary {
  attempts: AttemptRecord[];
}

/**
 * Bộ lọc danh sách: bắt buộc có `endpointId` hoặc `eventId` (spec 05, tránh quét cả bảng).
 * Kiểu hợp (union) này bắt buộc điều đó ngay lúc biên dịch: thiếu cả hai là lỗi kiểu.
 */
export type DeliveryScope =
  | { endpointId: Id<'endpoint'>; eventId?: Id<'event'> }
  | { endpointId?: Id<'endpoint'>; eventId: Id<'event'> };

/** Điều kiện lấy danh sách delivery: phạm vi, lọc thêm (phép AND), cursor và số phần tử. */
export type DeliveryListQuery = DeliveryScope & {
  status?: DeliveryStatus;
  failedReason?: DeliveryFailedReason;
  afterId?: Id<'delivery'>;
  limit: number;
};

/**
 * Port đọc delivery cho App. Bản thật: `PostgresDeliveryQueryStore`.
 *
 * Tách khỏi `DeliveryStore` của worker: hai tiến trình dùng hai việc khác nhau, worker không cần
 * hàm đọc cho App. Mọi hàm nhận `appId` và chỉ thấy delivery thuộc endpoint của app đó: không
 * tồn tại hay của app khác cho cùng một kết quả (API-04). Delivery của endpoint đã xóa mềm vẫn
 * đọc được, để tra lịch sử (spec 04).
 */
export interface DeliveryQueryStore {
  /** Đọc một delivery kèm attempt; không có hoặc của app khác → null. */
  findById(
    appId: Id<'app'>,
    id: Id<'delivery'>,
  ): Promise<DeliveryDetail | null>;

  /**
   * Danh sách mới nhất trước (thời gian tạo giảm dần, ID giảm dần).
   * - `endpointId` / `eventId` không thuộc app → `[]`, giống hệt phạm vi chưa có delivery nào.
   * - `afterId` không phải delivery của app → `'invalid_cursor'` (API-04).
   */
  list(
    appId: Id<'app'>,
    query: DeliveryListQuery,
  ): Promise<DeliverySummary[] | 'invalid_cursor'>;
}
