import type { Id } from '../../../core/id.js';
import type { EndpointOwnership } from '../../endpoints/contract/endpoints.contract.js';
import type {
  DeliveryDetail,
  DeliveryQueryStore,
} from '../ports/delivery-query-store.port.js';

/** Kết quả xem delivery: tìm thấy hoặc không (không tồn tại, của app khác: như nhau, API-04). */
export type GetDeliveryResult =
  { status: 'found'; delivery: DeliveryDetail } | { status: 'not_found' };

/** Use case: xem một delivery của app kèm các attempt theo thứ tự. */
export class GetDelivery {
  constructor(
    private readonly store: DeliveryQueryStore,
    private readonly endpoints: EndpointOwnership,
  ) {}

  /**
   * Đọc delivery `input.id` của app `input.appId`. Delivery thuộc app nào là do endpoint của nó
   * quyết định; kiểm xong mới đọc attempt, nên không bao giờ nạp lịch sử gửi của app khác.
   */
  async execute(input: {
    appId: Id<'app'>;
    id: Id<'delivery'>;
  }): Promise<GetDeliveryResult> {
    const delivery = await this.store.findById(input.id);
    if (!delivery) return { status: 'not_found' };
    const owned = await this.endpoints.endpointBelongsToApp(
      input.appId,
      delivery.endpointId,
    );
    if (!owned) return { status: 'not_found' };
    const attempts = await this.store.listAttempts(delivery.id);
    return { status: 'found', delivery: { ...delivery, attempts } };
  }
}
