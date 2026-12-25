import type { Id } from '../../../core/id.js';

/**
 * Các trạng thái của một delivery, đúng thứ tự của kiểu `delivery_status` ở database (spec 04,
 * vòng đời delivery). Khai báo một chỗ để use case, API và adapter của module dùng chung.
 */
export const DELIVERY_STATUSES = [
  'pending',
  'in_flight',
  'succeeded',
  'failed',
] as const;

/** Trạng thái của một delivery: `'pending' | 'in_flight' | 'succeeded' | 'failed'`. */
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Lý do delivery kết thúc ở `failed` (kiểu `delivery_failed_reason` ở database). */
export const DELIVERY_FAILED_REASONS = [
  'exhausted',
  'endpoint_deleted',
  'endpoint_disabled',
] as const;

/** Lý do `failed`: hết lượt retry, endpoint đã xóa hoặc đang bị vô hiệu hóa. */
export type DeliveryFailedReason = (typeof DELIVERY_FAILED_REASONS)[number];

/** Nhãn lỗi của một attempt không có mã HTTP (kiểu `attempt_error` ở database). */
export const ATTEMPT_ERRORS = [
  'timeout',
  'connection_refused',
  'dns',
  'tls',
  'ssrf_blocked',
  'circuit_open',
  'connection_error',
] as const;

/** Nhãn lỗi của một attempt, vd `'timeout'`, `'dns'`. */
export type AttemptErrorLabel = (typeof ATTEMPT_ERRORS)[number];

/**
 * Một delivery như App được xem (spec 05, mục Delivery). Không có trường vận hành nội bộ
 * (`lease_until`, `lease_token`, `gate_blocked_count`, `traceparent`): `lease_token` là mã giữ
 * quyền của worker, lộ ra là sai (WRK-09).
 */
export interface DeliverySummary {
  id: Id<'delivery'>;
  eventId: Id<'event'>;
  endpointId: Id<'endpoint'>;
  status: DeliveryStatus;
  /** Chỉ có khi `failed` (CHECK `deliveries_failed_reason_iff_failed` của schema). */
  failedReason: DeliveryFailedReason | null;
  /** Số attempt đã ghi trong chu kỳ hiện tại; replay thì đếm lại từ 0 (spec 04). */
  attemptCount: number;
  /** Đúng giá trị trong database, chỉ có nghĩa khi `pending`; việc ẩn đi do view lo. */
  nextAttemptAt: Date;
  /** Nhãn lỗi của lần gửi gần nhất, vd `http 500`, `timeout`; null khi chưa lỗi hoặc đã thành công. */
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
  /** Số thứ tự 1, 2, 3... suốt đời delivery, KHÔNG đếm lại khi replay (WRK-08). */
  attemptNumber: number;
  startedAt: Date;
  durationMs: number;
  httpStatus: number | null;
  /** Phần đầu phản hồi của người nhận, tối đa 1 KiB. */
  responseSnippet: string | null;
  error: AttemptErrorLabel | null;
}

/** Delivery kèm mọi attempt, cũ nhất trước (theo `attemptNumber`). */
export interface DeliveryDetail extends DeliverySummary {
  attempts: AttemptRecord[];
}

/**
 * Phạm vi khi xem danh sách: bắt buộc có `endpointId` hoặc `eventId` (spec 05, tránh quét cả bảng).
 * Kiểu hợp (union) này bắt buộc điều đó ngay lúc biên dịch: thiếu cả hai là lỗi kiểu.
 */
export type DeliveryScope =
  | { endpointId: Id<'endpoint'>; eventId?: Id<'event'> }
  | { endpointId?: Id<'endpoint'>; eventId: Id<'event'> };
