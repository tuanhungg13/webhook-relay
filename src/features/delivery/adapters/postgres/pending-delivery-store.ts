import type pg from 'pg';
import { idToUuid } from '../../../../core/id.js';
import type {
  NewDeliveries,
  PendingDeliveryStore,
} from '../../ports/pending-delivery-store.port.js';
import type { TransactionStep } from '../../../../platform/transaction.js';
import {
  toTransaction,
  withTransaction,
} from '../../../../adapters/postgres/transaction.js';

/** Hiện thực port `PendingDeliveryStore` bằng Postgres. */
export class PostgresPendingDeliveryStore implements PendingDeliveryStore {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Chèn mọi delivery bằng đúng một câu lệnh: `unnest` ghép hai mảng (ID delivery, ID endpoint)
   * thành các dòng. `ON CONFLICT DO NOTHING` dựa vào ràng buộc duy nhất DAT-10.
   */
  createPending(
    { eventId, createdAt, targets }: NewDeliveries,
    onCreated: TransactionStep,
  ): Promise<void> {
    return withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO deliveries (id, event_id, endpoint_id, status, attempt_count,
           next_attempt_at, gate_blocked_count, created_at, updated_at)
         SELECT d.id, $1, d.endpoint_id, 'pending', 0, $4, 0, $4, $4
         FROM unnest($2::uuid[], $3::uuid[]) AS d(id, endpoint_id)
         ON CONFLICT (event_id, endpoint_id) DO NOTHING`,
        [
          idToUuid(eventId),
          targets.map((target) => idToUuid(target.id)),
          targets.map((target) => idToUuid(target.endpointId)),
          createdAt,
        ],
      );
      await onCreated(toTransaction(client));
    });
  }
}
