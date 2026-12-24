import type { Id } from '../../../core/id.js';
import type {
  DeliveryListQuery,
  DeliveryQueryStore,
  DeliverySummary,
} from '../ports/delivery-query-store.port.js';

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
  constructor(private readonly store: DeliveryQueryStore) {}

  /**
   * Lấy tối đa `limit` delivery cũ hơn `afterId` (nếu có). Xin thêm một phần tử (`limit + 1`) để
   * biết còn trang sau hay không mà không cần đếm: có phần tử thừa nghĩa là còn.
   */
  async execute(
    input: DeliveryListQuery & { appId: Id<'app'> },
  ): Promise<ListDeliveriesResult> {
    const { appId, ...query } = input;
    const found = await this.store.list(appId, {
      ...query,
      limit: query.limit + 1,
    });
    if (found === 'invalid_cursor') return { status: 'invalid_cursor' };
    const deliveries = found.slice(0, query.limit);
    const hasMore = found.length > query.limit;
    return {
      status: 'ok',
      deliveries,
      nextAfterId: hasMore ? (deliveries.at(-1)?.id ?? null) : null,
    };
  }
}
