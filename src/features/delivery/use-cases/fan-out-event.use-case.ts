import { newId } from '../../../core/id.js';
import type { Transaction } from '../../../platform/transaction.js';
import type { EndpointSubscriptions } from '../../endpoints/contract/endpoints.contract.js';
import type {
  AcceptedEvent,
  EventAcceptedHandler,
} from '../../ingestion/contract/ingestion.contract.js';
import type { PendingDeliveryStore } from '../ports/pending-delivery-store.port.js';

/**
 * Use case fan-out: tạo một delivery `pending` cho mỗi endpoint đăng ký loại sự kiện vừa nhận.
 *
 * Giai đoạn 1 chạy ngay trong transaction nhận sự kiện, nên sự kiện và delivery cùng được lưu
 * hoặc cùng bị hủy. Endpoint bị xóa/tắt SAU lúc này vẫn có delivery; worker xử lý trường hợp đó.
 */
export class FanOutEvent implements EventAcceptedHandler {
  constructor(
    private readonly endpoints: EndpointSubscriptions,
    private readonly store: PendingDeliveryStore,
  ) {}

  /** Không endpoint nào khớp thì không tạo gì; sự kiện vẫn được nhận (API-20, DIS-03). */
  async onEventAccepted(event: AcceptedEvent, tx: Transaction): Promise<void> {
    const endpointIds = await this.endpoints.findSubscribed(event, tx);
    if (endpointIds.length === 0) return;
    await this.store.insertPending(
      {
        eventId: event.id,
        createdAt: event.createdAt,
        targets: endpointIds.map((endpointId) => ({
          id: newId('delivery', event.createdAt.getTime()),
          endpointId,
        })),
      },
      tx,
    );
  }
}
