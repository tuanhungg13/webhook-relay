import type pg from 'pg';
import { type Id, idFromUuid } from '../../../../core/id.js';
import type {
  MarkRequeuedInput,
  UndispatchedEventStore,
} from '../../ports/undispatched-event-store.port.js';

/** Hiện thực port `UndispatchedEventStore` bằng Postgres (bảng `events`, `outbox`). */
export class PostgresUndispatchedEventStore implements UndispatchedEventStore {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Một câu lệnh vừa tìm vừa ghi dấu nên hai reconciler chạy cùng lúc không đẩy trùng (RCN-02). Tìm
   * theo chỉ mục một phần `events_undispatched`.
   */
  async markRequeued(input: MarkRequeuedInput): Promise<Id<'event'>[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      `WITH lost AS (
         SELECT id FROM events e
         WHERE dispatched_at IS NULL AND created_at < $2
           AND (requeued_at IS NULL OR requeued_at < $2)
           AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.event_id = e.id)
         ORDER BY created_at LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE events SET requeued_at = $1
       FROM lost WHERE events.id = lost.id
       RETURNING events.id`,
      [input.now, input.staleBefore, input.limit],
    );
    return rows.map((row) => idFromUuid('event', row.id));
  }
}
