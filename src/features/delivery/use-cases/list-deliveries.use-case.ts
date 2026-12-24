import type { Id } from '../../../core/id.js';
import type { EndpointOwnership } from '../../endpoints/contract/endpoints.contract.js';
import type { EventOwnership } from '../../ingestion/contract/ingestion.contract.js';
import type {
  DeliveryFilter,
  DeliveryPosition,
  DeliveryQueryStore,
  DeliveryScope,
  DeliverySummary,
} from '../ports/delivery-query-store.port.js';

/** Đầu vào danh sách: app đang hỏi, phạm vi, lọc thêm, delivery cuối trang trước, cỡ trang. */
export type ListDeliveriesInput = DeliveryScope &
  DeliveryFilter & {
    appId: Id<'app'>;
    afterId?: Id<'delivery'>;
    limit: number;
  };

/**
 * Kết quả danh sách: một trang (`nextAfterId` là ID cuối trang để lấy trang sau, null khi hết)
 * hoặc `'invalid_cursor'` khi cursor không trỏ tới delivery của app này.
 */
export type ListDeliveriesResult =
  | {
      status: 'ok';
      deliveries: DeliverySummary[];
      nextAfterId: Id<'delivery'> | null;
    }
  | { status: 'invalid_cursor' };

/** Use case: danh sách delivery theo endpoint hoặc sự kiện, mới nhất trước (API-10). */
export class ListDeliveries {
  constructor(
    private readonly store: DeliveryQueryStore,
    private readonly endpoints: EndpointOwnership,
    private readonly events: EventOwnership,
  ) {}

  /**
   * Lấy tối đa `limit` delivery cũ hơn `afterId` (nếu có), chỉ trong dữ liệu của app `appId`.
   *
   * - `endpointId` / `eventId` không tồn tại hoặc của app khác → trang rỗng, giống hệt phạm vi
   *   chưa có delivery nào (API-04).
   * - `afterId` không phải delivery của app → `'invalid_cursor'`.
   */
  async execute(input: ListDeliveriesInput): Promise<ListDeliveriesResult> {
    const { appId, afterId, ...query } = input;
    // 1. Phạm vi phải thuộc app; kiểm trước cursor
    if (!(await this.scopeBelongsToApp(appId, query))) {
      return { status: 'ok', deliveries: [], nextAfterId: null };
    }
    // 2. Cursor chỉ mang ID: đổi ra vị trí (thời gian tạo, ID)
    let after: DeliveryPosition | undefined;
    if (afterId) {
      const position = await this.positionOf(appId, afterId);
      if (!position) return { status: 'invalid_cursor' };
      after = position;
    }
    // 3. Xin thêm một phần tử để biết còn trang sau hay không mà không cần đếm
    const found = await this.store.list({
      ...query,
      after,
      limit: query.limit + 1,
    });
    const deliveries = found.slice(0, query.limit);
    const hasMore = found.length > query.limit;
    return {
      status: 'ok',
      deliveries,
      nextAfterId: hasMore ? (deliveries.at(-1)?.id ?? null) : null,
    };
  }

  /** `endpointId` / `eventId` trong phạm vi (cái nào có) có thuộc app không. */
  private async scopeBelongsToApp(
    appId: Id<'app'>,
    { endpointId, eventId }: DeliveryScope,
  ): Promise<boolean> {
    if (
      endpointId &&
      !(await this.endpoints.endpointBelongsToApp(appId, endpointId))
    ) {
      return false;
    }
    return !eventId || (await this.events.eventBelongsToApp(appId, eventId));
  }

  /** Vị trí của delivery `id` nếu nó thuộc app (qua endpoint của nó); không thì null. */
  private async positionOf(
    appId: Id<'app'>,
    id: Id<'delivery'>,
  ): Promise<DeliveryPosition | null> {
    const delivery = await this.store.findById(id);
    if (!delivery) return null;
    const owned = await this.endpoints.endpointBelongsToApp(
      appId,
      delivery.endpointId,
    );
    return owned ? { id: delivery.id, createdAt: delivery.createdAt } : null;
  }
}
