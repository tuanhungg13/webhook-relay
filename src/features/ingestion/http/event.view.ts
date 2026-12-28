import type { EventDeliveryStatus } from '../contract/ingestion.contract.js';
import type { EventSummary } from '../domain/event.js';
import type { EventDetail } from '../use-cases/get-event.use-case.js';

/** Phản hồi nhận sự kiện (`202` mới, `200` trùng): chỉ ID và thời gian tạo của sự kiện. */
export interface IngestedEventView {
  id: string;
  created_at: string;
}

/** Kết quả của một sự kiện trong lô: đã nhận (mới hoặc trùng khóa), hoặc lỗi của riêng nó. */
export type BatchItemView =
  | ({ status: 'created' | 'duplicate' } & IngestedEventView)
  | {
      status: 'error';
      error: { code: string; message: string; details?: unknown };
    };

/** Sự kiện trong danh sách: không kèm payload cho nhẹ (spec 05). */
export interface EventSummaryView {
  id: string;
  customer_id: string;
  type: string;
  created_at: string;
}

/** Delivery tóm tắt trong chi tiết sự kiện. */
export interface EventDeliveryView {
  id: string;
  endpoint_id: string;
  status: EventDeliveryStatus;
  attempt_count: number;
}

/** Chi tiết sự kiện: đủ trường kèm payload và delivery tóm tắt. */
export interface EventDetailView extends EventSummaryView {
  payload: unknown;
  deliveries: EventDeliveryView[];
}

/** Đổi kết quả nhận sự kiện sang JSON công khai; thời gian dạng RFC 3339 UTC. */
export function toIngestedEventView(event: {
  id: string;
  createdAt: Date;
}): IngestedEventView {
  return { id: event.id, created_at: event.createdAt.toISOString() };
}

/** Đổi `EventSummary` sang JSON công khai. */
export function toEventSummaryView(event: EventSummary): EventSummaryView {
  return {
    id: event.id,
    customer_id: event.customerId,
    type: event.type,
    created_at: event.createdAt.toISOString(),
  };
}

/** Đổi `EventDetail` sang JSON công khai. */
export function toEventDetailView(event: EventDetail): EventDetailView {
  return {
    ...toEventSummaryView(event),
    payload: event.payload,
    deliveries: event.deliveries.map((delivery) => ({
      id: delivery.id,
      endpoint_id: delivery.endpointId,
      status: delivery.status,
      attempt_count: delivery.attemptCount,
    })),
  };
}
