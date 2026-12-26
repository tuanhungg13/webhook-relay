import type pg from 'pg';
import { idToUuid } from '../../../../core/id.js';
import type {
  NewDeliveries,
  PendingDeliveryStore,
} from '../../ports/pending-delivery-store.port.js';
import type { TransactionStep } from '../../../../platform/transaction.js';
import { createPostgresBatcher } from '../../../../adapters/postgres/batching.js';
import {
  runSteps,
  toTransaction,
  withTransaction,
} from '../../../../adapters/postgres/transaction.js';

/** Một lời gọi `createPending` đang đợi ghi. */
interface PendingWrite {
  deliveries: NewDeliveries;
  onCreated: TransactionStep;
}

/**
 * Hiện thực port `PendingDeliveryStore` bằng Postgres. Fan-out của nhiều sự kiện cùng lúc đi chung một
 * transaction (D-32); một sự kiện lỗi thì chỉ mình nó bị báo lỗi.
 */
export class PostgresPendingDeliveryStore implements PendingDeliveryStore {
  private readonly writes = createPostgresBatcher((items: PendingWrite[]) =>
    this.writeAll(items),
  );

  constructor(private readonly pool: pg.Pool) {}

  /** Đưa vào lô; trả về sau khi lô chứa nó đã commit. */
  createPending(
    deliveries: NewDeliveries,
    onCreated: TransactionStep,
  ): Promise<void> {
    return this.writes.call({ deliveries, onCreated });
  }

  /**
   * Chèn delivery của cả lô bằng một câu lệnh rồi chạy mọi `onCreated`, cùng một transaction. Xếp theo sự
   * kiện: hai `dispatcher` nhận trùng tin thì khóa dòng theo cùng thứ tự, không chờ vòng nhau (deadlock).
   */
  private writeAll(items: PendingWrite[]): Promise<void[]> {
    const rows = items
      .flatMap(({ deliveries: { eventId, createdAt, targets } }) =>
        targets.map((target) => ({ ...target, eventId, createdAt })),
      )
      .sort((a, b) => (a.eventId < b.eventId ? -1 : 1));
    return withTransaction(this.pool, async (client) => {
      if (rows.length > 0) await insertDeliveries(client, rows);
      await runSteps(
        items.map(({ onCreated }) => onCreated),
        toTransaction(client),
      );
      return items.map(() => undefined);
    });
  }
}

/** Một delivery mới cùng sự kiện của nó. */
type NewDeliveryRow = NewDeliveries['targets'][number] &
  Pick<NewDeliveries, 'eventId' | 'createdAt'>;

/** `unnest` ghép các mảng thành dòng. `ON CONFLICT DO NOTHING` dựa vào ràng buộc duy nhất DAT-10. */
async function insertDeliveries(
  client: pg.PoolClient,
  rows: NewDeliveryRow[],
): Promise<void> {
  await client.query(
    `INSERT INTO deliveries (id, event_id, endpoint_id, status, attempt_count,
       next_attempt_at, gate_blocked_count, created_at, updated_at)
     SELECT d.id, d.event_id, d.endpoint_id, 'pending', 0, d.at, 0, d.at, d.at
     FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[])
       AS d(id, event_id, endpoint_id, at)
     ON CONFLICT (event_id, endpoint_id) DO NOTHING`,
    [
      rows.map((row) => idToUuid(row.id)),
      rows.map((row) => idToUuid(row.eventId)),
      rows.map((row) => idToUuid(row.endpointId)),
      rows.map((row) => row.createdAt),
    ],
  );
}
