import type pg from 'pg';
import { type Id, idFromUuid, idToUuid } from '../../../../core/id.js';
import {
  createPostgresBatcher,
  TransactionBatcher,
} from '../../../../adapters/postgres/batching.js';
import type { Transaction } from '../../../../platform/transaction.js';
import type {
  EventContent,
  EventContentReader,
  EventDispatchMarker,
  EventOwnership,
  EventRoute,
  EventRouteReader,
} from '../../contract/ingestion.contract.js';

/** Một lần báo sự kiện đã fan-out. */
interface DispatchMark {
  id: Id<'event'>;
  at: Date;
}

/**
 * Hiện thực các contract mà module ingestion mở cho module khác, trên bảng `events`. Các lời gọi cùng lúc
 * của `dispatcher` và `worker` được gom lô (D-32).
 */
export class PostgresEventContracts
  implements
    EventContentReader,
    EventOwnership,
    EventRouteReader,
    EventDispatchMarker
{
  private readonly contents = createPostgresBatcher((ids: Id<'event'>[]) =>
    this.readContents(ids),
  );
  private readonly routes = createPostgresBatcher((ids: Id<'event'>[]) =>
    this.readRoutes(ids),
  );
  private readonly dispatchMarks = new TransactionBatcher<DispatchMark>(
    markEventsDispatched,
  );

  constructor(private readonly pool: pg.Pool) {}

  /** Tra bằng khóa chính. */
  findContent(id: Id<'event'>): Promise<EventContent | null> {
    return this.contents.call(id);
  }

  /** Tra bằng khóa chính, chỉ các cột cần cho fan-out. */
  findRoute(id: Id<'event'>): Promise<EventRoute | null> {
    return this.routes.call(id);
  }

  /** Xem `markEventsDispatched`. */
  markDispatched(id: Id<'event'>, at: Date, tx: Transaction): Promise<void> {
    return this.dispatchMarks.call(tx, { id, at });
  }

  /** Nội dung nhiều sự kiện; `payload` kiểu `jsonb` được `pg` đọc sẵn thành giá trị JavaScript. */
  private async readContents(
    ids: Id<'event'>[],
  ): Promise<(EventContent | null)[]> {
    const { rows } = await this.pool.query<{
      id: string;
      type: string;
      created_at: Date;
      payload: unknown;
    }>(
      'SELECT id, type, created_at, payload FROM events WHERE id = ANY($1::uuid[])',
      [ids.map(idToUuid)],
    );
    const found = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => {
      const row = found.get(idToUuid(id));
      if (!row) return null;
      const { type, created_at: createdAt, payload } = row;
      return { id, type, createdAt, payload };
    });
  }

  /** App, customer và loại của nhiều sự kiện. */
  private async readRoutes(ids: Id<'event'>[]): Promise<(EventRoute | null)[]> {
    const { rows } = await this.pool.query<{
      id: string;
      app_id: string;
      customer_id: string;
      type: string;
    }>(
      'SELECT id, app_id, customer_id, type FROM events WHERE id = ANY($1::uuid[])',
      [ids.map(idToUuid)],
    );
    const found = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => {
      const row = found.get(idToUuid(id));
      if (!row) return null;
      return {
        appId: idFromUuid('app', row.app_id),
        customerId: row.customer_id,
        type: row.type,
      };
    });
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

/**
 * Đánh dấu nhiều sự kiện đã fan-out. `COALESCE`: fan-out chạy lặp thì giữ mốc lần đầu.
 *
 * KHÔNG viết điều kiện `dispatched_at IS NULL`: nó khớp chỉ mục một phần `events_undispatched`, và lúc hàng
 * đợi vừa rỗng thì Postgres tưởng chỉ mục đó gần như không có gì nên dùng nó thay cho khóa chính. Tin dồn về
 * là mỗi lần đánh dấu phải dò mọi sự kiện đang tồn (đã đo: 5.000–7.000 trang thay vì 9).
 */
async function markEventsDispatched(
  client: pg.PoolClient,
  marks: DispatchMark[],
): Promise<void> {
  await client.query(
    `UPDATE events SET dispatched_at = COALESCE(events.dispatched_at, mark.at)
     FROM unnest($1::uuid[], $2::timestamptz[]) AS mark(id, at)
     WHERE events.id = mark.id`,
    [marks.map(({ id }) => idToUuid(id)), marks.map(({ at }) => at)],
  );
}
