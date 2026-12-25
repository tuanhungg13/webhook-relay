import { type Id, newId } from '../../../core/id.js';
import type { Clock } from '../../../platform/clock.js';
import type { EndpointSubscriptions } from '../../endpoints/contract/endpoints.contract.js';
import type {
  EventDispatchMarker,
  EventRouteReader,
} from '../../ingestion/contract/ingestion.contract.js';
import type { PendingDeliveryStore } from '../ports/pending-delivery-store.port.js';

/**
 * Kết quả fan-out: đã xong kèm số endpoint khớp (có thể là 0), hoặc sự kiện không còn (đã bị xóa theo
 * thời hạn giữ dữ liệu).
 */
export type FanOutResult =
  { status: 'dispatched'; endpointCount: number } | { status: 'event_gone' };

/** Thứ `FanOutEvent` cần. `events` và `endpoints` là contract của module khác (ARCH-16). */
export interface FanOutDeps {
  events: EventRouteReader & EventDispatchMarker;
  endpoints: EndpointSubscriptions;
  store: PendingDeliveryStore;
  clock: Clock;
}

/**
 * Use case fan-out: tạo một delivery `pending` cho mỗi endpoint đăng ký loại sự kiện này (spec 07,
 * Dispatcher).
 *
 * An toàn khi chạy lặp vì hàng đợi có thể giao một tin nhiều lần (DIS-02). Endpoint khớp tính tại lúc
 * chạy (DIS-04); endpoint bị xóa/tắt SAU lúc này vẫn có delivery, worker xử lý trường hợp đó.
 */
export class FanOutEvent {
  constructor(private readonly deps: FanOutDeps) {}

  /** Không endpoint nào khớp thì không tạo gì nhưng vẫn đánh dấu đã fan-out (API-20, DIS-03). */
  async execute(eventId: Id<'event'>): Promise<FanOutResult> {
    const { events, endpoints, store, clock } = this.deps;
    // 1. Đọc trước, ngoài transaction, để transaction ở bước 2 thật ngắn
    const route = await events.findRoute(eventId);
    if (!route) return { status: 'event_gone' };
    const endpointIds = await endpoints.findSubscribed(route);
    // 2. Tạo delivery và đánh dấu sự kiện, cùng thành công hoặc cùng hủy. Giờ là LÚC NÀY chứ không phải
    //    lúc nhận sự kiện: hàng đợi dồn lâu mà lấy giờ cũ thì delivery vừa sinh ra đã bị coi là quá hạn.
    const now = clock.now();
    await store.createPending(
      {
        eventId,
        createdAt: now,
        targets: endpointIds.map((endpointId) => ({
          id: newId('delivery', now.getTime()),
          endpointId,
        })),
      },
      (tx) => events.markDispatched(eventId, now, tx),
    );
    return { status: 'dispatched', endpointCount: endpointIds.length };
  }
}
