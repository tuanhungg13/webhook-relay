import type { Id } from '../../../core/id.js';
import type { EndpointOwnership } from '../../endpoints/contract/endpoints.contract.js';
import type { EventOwnership } from '../../ingestion/contract/ingestion.contract.js';
import type {
  DeliveryDetail,
  DeliveryFailedReason,
  DeliveryScope,
  DeliveryStatus,
  DeliverySummary,
} from '../domain/delivery.js';
import type { DeliveryQueryStore } from '../ports/delivery-query-store.port.js';

/** Điều kiện lấy danh sách delivery của một app: phạm vi và các trường lọc ghép bằng phép AND. */
export type OwnedDeliveryQuery = DeliveryScope & {
  /** App đang hỏi: chỉ thấy dữ liệu của app này. */
  appId: Id<'app'>;
  status?: DeliveryStatus;
  failedReason?: DeliveryFailedReason;
  /** ID delivery cuối trang trước; không có thì lấy trang đầu. */
  afterId?: Id<'delivery'>;
  limit: number;
};

/** Kết quả lấy danh sách: các delivery, hoặc `invalid_cursor` khi `afterId` không thuộc app. */
export type OwnedDeliveryList =
  | { status: 'ok'; deliveries: DeliverySummary[] }
  | { status: 'invalid_cursor' };

/**
 * Cửa DUY NHẤT để use case đọc delivery thay cho một app (API-04, ARCH-18).
 *
 * Bảng `deliveries` không biết delivery thuộc app nào, nên `DeliveryQueryStore` không kiểm được. Mọi
 * hàm ở đây bắt buộc có `appId` và kiểm quyền trước khi trả dữ liệu, nên use case mới không thể
 * quên. Test `module-structure.spec.ts` cấm use case khác import thẳng `DeliveryQueryStore`.
 */
export class OwnedDeliveries {
  constructor(
    private readonly store: DeliveryQueryStore,
    private readonly endpoints: EndpointOwnership,
    private readonly events: EventOwnership,
  ) {}

  /** Delivery `id` nếu nó thuộc app; không tồn tại hay của app khác đều là null. */
  async find(
    appId: Id<'app'>,
    id: Id<'delivery'>,
  ): Promise<DeliverySummary | null> {
    const delivery = await this.store.findById(id);
    if (!delivery) return null;
    // Delivery thuộc app nào là do endpoint của nó quyết định.
    const owned = await this.endpoints.endpointBelongsToApp(
      appId,
      delivery.endpointId,
    );
    return owned ? delivery : null;
  }

  /** Như `find`, kèm các attempt; đúng app rồi mới đọc attempt. */
  async findDetail(
    appId: Id<'app'>,
    id: Id<'delivery'>,
  ): Promise<DeliveryDetail | null> {
    const delivery = await this.find(appId, id);
    if (!delivery) return null;
    const attempts = await this.store.listAttempts(delivery.id);
    return { ...delivery, attempts };
  }

  /**
   * Danh sách mới nhất trước, chỉ trong dữ liệu của app.
   *
   * - `endpointId` / `eventId` không tồn tại hoặc của app khác → danh sách rỗng, giống hệt phạm vi
   *   chưa có delivery nào.
   * - `afterId` không phải delivery của app → `invalid_cursor`. Phạm vi được kiểm trước cursor.
   */
  async list(query: OwnedDeliveryQuery): Promise<OwnedDeliveryList> {
    const { appId, afterId, ...rest } = query;
    if (!(await this.scopeBelongsToApp(appId, rest)))
      return { status: 'ok', deliveries: [] };
    if (!afterId)
      return { status: 'ok', deliveries: await this.store.list(rest) };
    // Cursor chỉ mang ID: đổi ra vị trí (thời gian tạo, ID) để store cắt trang.
    const last = await this.find(appId, afterId);
    if (!last) return { status: 'invalid_cursor' };
    const after = { id: last.id, createdAt: last.createdAt };
    return {
      status: 'ok',
      deliveries: await this.store.list({ ...rest, after }),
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
}
