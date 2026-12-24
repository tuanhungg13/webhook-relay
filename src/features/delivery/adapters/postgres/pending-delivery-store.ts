import { idToUuid } from '../../../../core/id.js';
import type {
  NewDeliveries,
  PendingDeliveryStore,
} from '../../ports/pending-delivery-store.port.js';
import type { Transaction } from '../../../../platform/transaction.js';
import { clientOf } from '../../../../adapters/postgres/transaction.js';

/**
 * Hiện thực port `PendingDeliveryStore` bằng Postgres. Không cần pool: luôn ghi trên transaction
 * của bên gọi.
 */
export class PostgresPendingDeliveryStore implements PendingDeliveryStore {
  /**
   * Chèn mọi delivery bằng đúng một câu lệnh: `unnest` ghép hai mảng (ID delivery, ID endpoint)
   * thành các dòng.
   */
  async insertPending(
    { eventId, createdAt, targets }: NewDeliveries,
    tx: Transaction,
  ): Promise<void> {
    await clientOf(tx).query(
      `INSERT INTO deliveries (id, event_id, endpoint_id, status, attempt_count,
         next_attempt_at, gate_blocked_count, created_at, updated_at)
       SELECT d.id, $1, d.endpoint_id, 'pending', 0, $4, 0, $4, $4
       FROM unnest($2::uuid[], $3::uuid[]) AS d(id, endpoint_id)`,
      [
        idToUuid(eventId),
        targets.map((target) => idToUuid(target.id)),
        targets.map((target) => idToUuid(target.endpointId)),
        createdAt,
      ],
    );
  }
}
