import type pg from 'pg';
import { type Id, idFromUuid, idToUuid } from '../../../../core/id.js';
import { clientOf } from '../../../../adapters/postgres/transaction.js';
import type { Transaction } from '../../../../platform/transaction.js';
import type {
  EventContent,
  EventContentReader,
  EventDispatchMarker,
  EventOwnership,
  EventRoute,
  EventRouteReader,
} from '../../contract/ingestion.contract.js';

/** Hiện thực các contract mà module ingestion mở cho module khác, trên bảng `events`. */
export class PostgresEventContracts
  implements
    EventContentReader,
    EventOwnership,
    EventRouteReader,
    EventDispatchMarker
{
  constructor(private readonly pool: pg.Pool) {}

  /** Tra bằng khóa chính; `payload` kiểu `jsonb` được `pg` đọc sẵn thành giá trị JavaScript. */
  async findContent(id: Id<'event'>): Promise<EventContent | null> {
    const { rows } = await this.pool.query<{
      type: string;
      created_at: Date;
      payload: unknown;
    }>('SELECT type, created_at, payload FROM events WHERE id = $1', [
      idToUuid(id),
    ]);
    const row = rows[0];
    if (!row) return null;
    return {
      id,
      type: row.type,
      createdAt: row.created_at,
      payload: row.payload,
    };
  }

  /** Tra bằng khóa chính, chỉ các cột cần cho fan-out. */
  async findRoute(id: Id<'event'>): Promise<EventRoute | null> {
    const { rows } = await this.pool.query<{
      app_id: string;
      customer_id: string;
      type: string;
    }>('SELECT app_id, customer_id, type FROM events WHERE id = $1', [
      idToUuid(id),
    ]);
    const row = rows[0];
    if (!row) return null;
    return {
      appId: idFromUuid('app', row.app_id),
      customerId: row.customer_id,
      type: row.type,
    };
  }

  /**
   * `COALESCE`: fan-out chạy lặp thì giữ mốc lần đầu.
   *
   * KHÔNG viết điều kiện `dispatched_at IS NULL`: nó khớp chỉ mục một phần `events_undispatched`, và lúc
   * hàng đợi vừa rỗng thì Postgres tưởng chỉ mục đó gần như không có gì nên dùng nó thay cho khóa chính.
   * Tin dồn về là mỗi lần đánh dấu phải dò mọi sự kiện đang tồn (đã đo: 5.000–7.000 trang thay vì 9).
   */
  async markDispatched(
    id: Id<'event'>,
    at: Date,
    tx: Transaction,
  ): Promise<void> {
    await clientOf(tx).query(
      'UPDATE events SET dispatched_at = COALESCE(dispatched_at, $2) WHERE id = $1',
      [idToUuid(id), at],
    );
  }

  /** Tra bằng khóa chính, không đọc payload. */
  async eventBelongsToApp(appId: Id<'app'>, id: Id<'event'>): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM events WHERE id = $1 AND app_id = $2',
      [idToUuid(id), idToUuid(appId)],
    );
    return rowCount === 1;
  }
}
