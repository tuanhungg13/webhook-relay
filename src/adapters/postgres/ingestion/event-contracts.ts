import type pg from 'pg';
import { type Id, idToUuid } from '../../../core/id.js';
import type {
  EventContent,
  EventContents,
  EventOwnership,
} from '../../../features/ingestion/contract/ingestion.contract.js';

/** Hiện thực các contract mà module ingestion mở cho module khác, trên bảng `events`. */
export class PostgresEventContracts implements EventContents, EventOwnership {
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

  /** Tra bằng khóa chính, không đọc payload. */
  async eventBelongsToApp(appId: Id<'app'>, id: Id<'event'>): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM events WHERE id = $1 AND app_id = $2',
      [idToUuid(id), idToUuid(appId)],
    );
    return rowCount === 1;
  }
}
