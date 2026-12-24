import type { Id } from '../../../core/id.js';
import type { DeliverySummary } from '../ports/delivery-query-store.port.js';
import type {
  OwnedDeliveries,
  OwnedDeliveryQuery,
} from './owned-deliveries.js';

/** Đầu vào danh sách: app đang hỏi, phạm vi, lọc thêm, delivery cuối trang trước, cỡ trang. */
export type ListDeliveriesInput = OwnedDeliveryQuery & { appId: Id<'app'> };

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
  constructor(private readonly deliveries: OwnedDeliveries) {}

  /**
   * Lấy tối đa `limit` delivery cũ hơn `afterId` (nếu có), chỉ trong dữ liệu của app `appId`. Xin
   * thêm một phần tử (`limit + 1`) để biết còn trang sau hay không mà không cần đếm.
   */
  async execute(input: ListDeliveriesInput): Promise<ListDeliveriesResult> {
    const { appId, ...query } = input;
    const found = await this.deliveries.list(appId, {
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
