import type { Id } from '../../../core/id.js';
import type { DeliveryDetail } from '../ports/delivery-query-store.port.js';
import type { OwnedDeliveries } from './owned-deliveries.js';

/** Kết quả xem delivery: tìm thấy hoặc không (không tồn tại, của app khác: như nhau, API-04). */
export type GetDeliveryResult =
  { status: 'found'; delivery: DeliveryDetail } | { status: 'not_found' };

/** Use case: xem một delivery của app kèm các attempt theo thứ tự. */
export class GetDelivery {
  constructor(private readonly deliveries: OwnedDeliveries) {}

  /** Đọc delivery `input.id` của app `input.appId`. */
  async execute(input: {
    appId: Id<'app'>;
    id: Id<'delivery'>;
  }): Promise<GetDeliveryResult> {
    const delivery = await this.deliveries.findDetail(input.appId, input.id);
    if (!delivery) return { status: 'not_found' };
    return { status: 'found', delivery };
  }
}
