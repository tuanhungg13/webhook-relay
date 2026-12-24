import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { type Id, parseId } from '../../../core/id.js';
import { ApiError } from '../../../platform/http/api-error.js';
import {
  type AuthenticatedApp,
  CurrentApp,
} from '../../../platform/http/current-app.js';
import {
  decodeCursor,
  encodeCursor,
} from '../../../platform/http/pagination.js';
import {
  parseWith,
  validationFailed,
} from '../../../platform/http/validate.js';
import type { GetDelivery } from '../use-cases/get-delivery.use-case.js';
import type { ListDeliveries } from '../use-cases/list-deliveries.use-case.js';
import { listDeliveriesQuery } from './delivery.schemas.js';
import {
  type DeliveryDetailView,
  type DeliverySummaryView,
  toDeliveryDetailView,
  toDeliverySummaryView,
} from './delivery.view.js';

/** Hai use case đọc delivery, gom lại để controller nhận qua một tham số; lắp ở `ApiModule`. */
export interface DeliveryUseCases {
  get: GetDelivery;
  list: ListDeliveries;
}

/** Token Nest để tiêm `DeliveryUseCases` (interface không tồn tại lúc chạy nên cần một Symbol). */
export const DELIVERY_USE_CASES = Symbol('DeliveryUseCases');

/** Phản hồi của `GET /v1/deliveries`: một trang và cursor trang sau (null khi hết, API-10). */
interface DeliveryListView {
  data: DeliverySummaryView[];
  next_cursor: string | null;
}

/**
 * Các route chỉ đọc `/v1/deliveries...` (spec 05, mục Delivery). Mọi route cần API key (guard
 * toàn cục). Replay (API-50) thuộc giai đoạn 2.
 *
 * Delivery không tồn tại, của app khác hay ID sai định dạng đều trả CÙNG một `404` (DAT-04,
 * API-04); cursor trỏ tới delivery của app khác là `422` như cursor hỏng.
 */
@Controller('v1/deliveries')
export class DeliveriesController {
  constructor(
    @Inject(DELIVERY_USE_CASES) private readonly useCases: DeliveryUseCases,
  ) {}

  /** Danh sách delivery theo endpoint hoặc sự kiện, mới nhất trước (API-10). */
  @Get()
  async list(
    @CurrentApp() app: AuthenticatedApp,
    @Query() query: unknown,
  ): Promise<DeliveryListView> {
    const input = parseWith(listDeliveriesQuery, query);
    const afterId =
      input.cursor === undefined
        ? undefined
        : decodeCursor(input.cursor, (id) => parseId('delivery', id));
    const result = await this.useCases.list.execute({
      appId: app.appId,
      ...input.scope,
      status: input.status,
      failedReason: input.failed_reason,
      afterId,
      limit: input.limit,
    });
    if (result.status === 'invalid_cursor') {
      throw validationFailed([{ field: 'cursor', message: 'invalid cursor' }]);
    }
    return {
      data: result.deliveries.map(toDeliverySummaryView),
      next_cursor: result.nextAfterId && encodeCursor(result.nextAfterId),
    };
  }

  /** Xem một delivery kèm các attempt theo thứ tự. */
  @Get(':id')
  async get(
    @CurrentApp() app: AuthenticatedApp,
    @Param('id') id: string,
  ): Promise<DeliveryDetailView> {
    const result = await this.useCases.get.execute({
      appId: app.appId,
      id: deliveryIdOr404(id),
    });
    if (result.status === 'not_found') throw notFound();
    return toDeliveryDetailView(result.delivery);
  }
}

/** Đọc ID delivery từ đường dẫn; sai định dạng thì ném `404` y như không tìm thấy (DAT-04). */
function deliveryIdOr404(text: string): Id<'delivery'> {
  const id = parseId('delivery', text);
  if (id === null) throw notFound();
  return id;
}

/** `404` duy nhất của delivery: message cố định để mọi trường hợp không tìm thấy giống từng byte. */
function notFound(): ApiError {
  return new ApiError(404, 'not_found', 'delivery not found');
}
