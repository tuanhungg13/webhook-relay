import { z } from 'zod';
import {
  DELIVERY_FAILED_REASONS,
  DELIVERY_STATUSES,
} from '../../../core/delivery-state.js';
import { type IdKind, parseId } from '../../../core/id.js';
import { paginationQuery } from '../../../platform/http/pagination.js';
import type { DeliveryScope } from '../ports/delivery-query-store.port.js';

/** ID loại `kind` trong query string; sai định dạng hay sai tiền tố → `422` kèm tên trường. */
function idParam<K extends IdKind>(kind: K) {
  return z.string().transform((text, ctx) => {
    const id = parseId(kind, text);
    if (id === null) {
      ctx.addIssue({ code: 'custom', message: `must be a ${kind} id` });
      return z.NEVER;
    }
    return id;
  });
}

/**
 * Query của `GET /v1/deliveries`: phân trang, lọc `endpoint_id` / `event_id` (bắt buộc ít nhất
 * một, spec 05: tránh quét cả bảng), `status`, `failed_reason`.
 *
 * Hai ID được gom thành `scope` kiểu `DeliveryScope`, nên phía sau không phải kiểm lại "có ít
 * nhất một". Thiếu cả hai thì lỗi gắn vào trường `endpoint_id`.
 */
export const listDeliveriesQuery = z
  .object({
    ...paginationQuery,
    endpoint_id: idParam('endpoint').optional(),
    event_id: idParam('event').optional(),
    status: z.enum(DELIVERY_STATUSES).optional(),
    failed_reason: z.enum(DELIVERY_FAILED_REASONS).optional(),
  })
  .transform(({ endpoint_id, event_id, ...rest }, ctx) => {
    let scope: DeliveryScope;
    if (event_id !== undefined) {
      scope = { eventId: event_id, endpointId: endpoint_id };
    } else if (endpoint_id !== undefined) {
      scope = { endpointId: endpoint_id };
    } else {
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint_id'],
        message: 'endpoint_id or event_id is required',
      });
      return z.NEVER;
    }
    return { ...rest, scope };
  });
