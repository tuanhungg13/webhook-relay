/**
 * Các trạng thái của một delivery, đúng thứ tự của kiểu `delivery_status` ở database (spec 04,
 * vòng đời delivery). Khai báo một chỗ để feature ingestion, delivery và adapter dùng chung.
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
