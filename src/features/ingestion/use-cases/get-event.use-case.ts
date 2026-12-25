import type { Id } from '../../../core/id.js';
import type {
  EventDeliveryReader,
  EventDelivery,
} from '../contract/ingestion.contract.js';
import type { EventRecord } from '../domain/event.js';
import type { EventStore } from '../ports/event-store.port.js';

/** Sự kiện đầy đủ kèm payload và delivery tóm tắt (cũ nhất trước). */
export interface EventDetail extends EventRecord {
  deliveries: EventDelivery[];
}

/** Kết quả xem sự kiện: tìm thấy hoặc không (không tồn tại, của app khác: như nhau, API-04). */
export type GetEventResult =
  { status: 'found'; event: EventDetail } | { status: 'not_found' };

/** Use case: xem một sự kiện của app kèm delivery tóm tắt. */
export class GetEvent {
  constructor(
    private readonly store: EventStore,
    private readonly deliveries: EventDeliveryReader,
  ) {}

  /** Đọc sự kiện `input.id` của app `input.appId`; đúng app rồi mới hỏi delivery của nó (API-04). */
  async execute(input: {
    appId: Id<'app'>;
    id: Id<'event'>;
  }): Promise<GetEventResult> {
    const event = await this.store.findById(input.appId, input.id);
    if (!event) return { status: 'not_found' };
    const deliveries = await this.deliveries.listByEvent(event.id);
    return { status: 'found', event: { ...event, deliveries } };
  }
}
