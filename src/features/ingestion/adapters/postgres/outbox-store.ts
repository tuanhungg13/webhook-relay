import type pg from 'pg';
import { type Id, idFromUuid } from '../../../../core/id.js';
import { withTransaction } from '../../../../adapters/postgres/transaction.js';
import type { OutboxStore } from '../../ports/outbox-store.port.js';

/** Hiện thực port `OutboxStore` bằng Postgres (bảng `outbox`). */
export class PostgresOutboxStore implements OutboxStore {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Khóa một lô → `publish` → xóa → commit. `FOR UPDATE SKIP LOCKED`: khóa các dòng được chọn và bỏ
   * qua dòng relay khác đang khóa.
   *
   * Transaction mở suốt lúc `publish` gọi Redis, nên `publish` PHẢI có hạn chờ (REL-05). Đẩy xong mà
   * commit lỗi thì lượt sau đẩy trùng, vô hại (REL-03).
   */
  relayBatch(
    limit: number,
    publish: (ids: Id<'event'>[]) => Promise<void>,
  ): Promise<number> {
    return withTransaction(this.pool, async (client) => {
      // `id` kiểu bigint được `pg` trả về dạng chuỗi; chỉ dùng để xóa nên giữ nguyên.
      const { rows } = await client.query<{ id: string; event_id: string }>(
        `SELECT id, event_id FROM outbox
         ORDER BY id LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      if (rows.length === 0) return 0;
      await publish(rows.map((row) => idFromUuid('event', row.event_id)));
      await client.query('DELETE FROM outbox WHERE id = ANY($1::bigint[])', [
        rows.map((row) => row.id),
      ]);
      return rows.length;
    });
  }
}
