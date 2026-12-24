import type {
  AttemptErrorLabel,
  DeliveryFailedReason,
  DeliveryStatus,
} from '../../../core/delivery-state.js';
import type {
  AttemptRecord,
  DeliveryDetail,
  DeliverySummary,
} from '../ports/delivery-query-store.port.js';

/** Delivery trong danh sách (spec 05, mục Delivery); thời gian dạng RFC 3339 UTC. */
export interface DeliverySummaryView {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: DeliveryStatus;
  failed_reason: DeliveryFailedReason | null;
  attempt_count: number;
  /** Lúc sẽ gửi lần tới; chỉ có khi `pending`, trạng thái khác là null (quyết định #3, lát 7). */
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** Một attempt trong chi tiết delivery. */
export interface AttemptView {
  id: string;
  attempt_number: number;
  started_at: string;
  duration_ms: number;
  http_status: number | null;
  response_snippet: string | null;
  error: AttemptErrorLabel | null;
}

/** Chi tiết delivery: đủ trường kèm attempt, cũ nhất trước. */
export interface DeliveryDetailView extends DeliverySummaryView {
  attempts: AttemptView[];
}

/**
 * Đổi `DeliverySummary` sang JSON công khai.
 *
 * `next_attempt_at` của delivery đã `succeeded` / `failed` / `in_flight` là giá trị cũ còn sót
 * trong database; trả ra thì App dễ hiểu nhầm là "sắp gửi lại", nên đổi thành null.
 */
export function toDeliverySummaryView(
  delivery: DeliverySummary,
): DeliverySummaryView {
  return {
    id: delivery.id,
    event_id: delivery.eventId,
    endpoint_id: delivery.endpointId,
    status: delivery.status,
    failed_reason: delivery.failedReason,
    attempt_count: delivery.attemptCount,
    next_attempt_at:
      delivery.status === 'pending'
        ? delivery.nextAttemptAt.toISOString()
        : null,
    last_error: delivery.lastError,
    created_at: delivery.createdAt.toISOString(),
    updated_at: delivery.updatedAt.toISOString(),
  };
}

/** Đổi `DeliveryDetail` sang JSON công khai. */
export function toDeliveryDetailView(
  delivery: DeliveryDetail,
): DeliveryDetailView {
  return {
    ...toDeliverySummaryView(delivery),
    attempts: delivery.attempts.map(toAttemptView),
  };
}

/** Đổi một `AttemptRecord` sang JSON công khai. */
function toAttemptView(attempt: AttemptRecord): AttemptView {
  return {
    id: attempt.id,
    attempt_number: attempt.attemptNumber,
    started_at: attempt.startedAt.toISOString(),
    duration_ms: attempt.durationMs,
    http_status: attempt.httpStatus,
    response_snippet: attempt.responseSnippet,
    error: attempt.error,
  };
}
