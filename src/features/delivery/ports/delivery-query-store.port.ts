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

/** Phần lọc thêm, ghép với phạm vi bằng phép AND. */
export interface DeliveryFilter {
  status?: DeliveryStatus;
  failedReason?: DeliveryFailedReason;
}

/** Vị trí của delivery cuối trang trước: lấy tiếp các delivery cũ hơn (thời gian tạo, ID) này. */
export type DeliveryPosition = Pick<DeliverySummary, 'id' | 'createdAt'>;

/** Điều kiện lấy danh sách delivery: phạm vi, lọc thêm, vị trí bắt đầu và số phần tử. */
export type DeliveryListQuery = DeliveryScope &
  DeliveryFilter & { after?: DeliveryPosition; limit: number };

/**
 * Port đọc delivery cho App. Bản thật: `PostgresDeliveryQueryStore`.
 *
 * Tách khỏi `DeliveryStore` của worker: hai tiến trình dùng hai việc khác nhau, worker không cần
 * hàm đọc cho App.
 *
 * CẨN THẬN: bảng `deliveries` không biết delivery thuộc app nào, nên các hàm ở đây KHÔNG kiểm
 * app. Use case gọi chúng PHẢI hỏi `EndpointOwnership` / `EventOwnership` trước khi trả dữ liệu ra
 * ngoài (API-04, ARCH-18).
 */
export interface DeliveryQueryStore {
  /** Đọc một delivery, chưa kèm attempt; không có → null. */
  findById(id: Id<'delivery'>): Promise<DeliverySummary | null>;

  /** Các attempt của delivery, cũ nhất trước (theo `attemptNumber`); chưa có thì `[]`. */
  listAttempts(id: Id<'delivery'>): Promise<AttemptRecord[]>;

  /** Danh sách mới nhất trước (thời gian tạo giảm dần, ID giảm dần). */
  list(query: DeliveryListQuery): Promise<DeliverySummary[]>;
}
