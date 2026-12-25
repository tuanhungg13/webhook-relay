import type pg from 'pg';
import { type Id, idFromUuid, idToUuid } from '../../../../core/id.js';
import type { EventRecord, EventSummary } from '../../domain/event.js';
import type {
  EventListQuery,
  EventListResult,
  EventStore,
  IdempotencyClaim,
  IngestOutcome,
  NewEvent,
} from '../../ports/event-store.port.js';
import { withTransaction } from '../../../../adapters/postgres/transaction.js';

/** Một dòng `events` (không payload) như `pg` trả về. */
interface EventRow {
  id: string;
  customer_id: string;
  type: string;
  created_at: Date;
}

/** Một dòng `events` kèm payload; `jsonb` được `pg` đọc sẵn thành giá trị JavaScript. */
interface EventDetailRow extends EventRow {
  payload: unknown;
}

/** Khóa idempotency đã có cùng sự kiện nó trỏ tới. */
interface ExistingKeyRow {
  request_hash: Buffer;
  event_id: string;
  event_created_at: Date;
}

/**
 * Hiện thực port `EventStore` bằng Postgres (bảng `events`, `idempotency_keys`, `outbox`).
 * TypeID đổi sang UUID ở đây (DAT-03); giá trị truyền qua tham số `$n` để chống SQL injection.
 */
export class PostgresEventStore implements EventStore {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Nhận sự kiện trong một transaction: khóa idempotency → sự kiện → outbox (ING-02).
   *
   * Khóa ghi TRƯỚC sự kiện (ING-03.6): request thua cuộc đụng khóa là dừng ngay, không bao giờ
   * ghi payload. Khóa ngoại tới sự kiện được hoãn tới COMMIT nên thứ tự này hợp lệ.
   */
  ingest(input: {
    event: NewEvent;
    idempotency: IdempotencyClaim | null;
  }): Promise<IngestOutcome> {
    const { event, idempotency } = input;
    return withTransaction(this.pool, async (client) => {
      if (idempotency) {
        const claimed = await claimKey(client, event, idempotency);
        if (!claimed) return readExistingKey(client, event.appId, idempotency);
      }
      await insertEvent(client, event);
      await insertOutbox(client, event);
      return { status: 'created' };
    });
  }

  /** Đọc sự kiện của app kèm payload. */
  async findById(
    appId: Id<'app'>,
    id: Id<'event'>,
  ): Promise<EventRecord | null> {
    const { rows } = await this.pool.query<EventDetailRow>(
      `SELECT id, customer_id, type, payload, created_at FROM events
       WHERE id = $1 AND app_id = $2`,
      [idToUuid(id), idToUuid(appId)],
    );
    const row = rows[0];
    return row ? { ...toSummary(row), payload: row.payload } : null;
  }

  /**
   * Danh sách mới nhất trước, phân trang kiểu keyset (lấy các dòng "nhỏ hơn" dòng cuối trang
   * trước, không dùng OFFSET nên trang sâu vẫn nhanh) trên chỉ mục `events_by_customer`.
   */
  async list(
    appId: Id<'app'>,
    query: EventListQuery,
  ): Promise<EventListResult> {
    // 1. Cursor chỉ chứa ID; tra thời gian tạo của nó, nhưng chỉ trong đúng (app, customer):
    //    tra không lọc thì cursor mang ID của app khác vẫn ra trang, lộ việc sự kiện tồn tại.
    let cursorCreatedAt: Date | null = null;
    if (query.afterId) {
      const cursor = await this.pool.query<{ created_at: Date }>(
        `SELECT created_at FROM events
         WHERE id = $1 AND app_id = $2 AND customer_id = $3`,
        [idToUuid(query.afterId), idToUuid(appId), query.customerId],
      );
      if (!cursor.rows[0]) return { status: 'invalid_cursor' };
      cursorCreatedAt = cursor.rows[0].created_at;
    }
    // 2. `$n IS NULL OR ...`: tham số null thì bỏ điều kiện đó (không lọc type / trang đầu).
    const { rows } = await this.pool.query<EventRow>(
      `SELECT id, customer_id, type, created_at FROM events
       WHERE app_id = $1 AND customer_id = $2
         AND ($3::text IS NULL OR type = $3)
         AND ($4::timestamptz IS NULL OR (created_at, id) < ($4, $5::uuid))
       ORDER BY created_at DESC, id DESC
       LIMIT $6`,
      [
        idToUuid(appId),
        query.customerId,
        query.type ?? null,
        cursorCreatedAt,
        query.afterId ? idToUuid(query.afterId) : null,
        query.limit,
      ],
    );
    return { status: 'ok', events: rows.map(toSummary) };
  }
}

/**
 * Ghi khóa idempotency. Trả true nếu request này giữ được khóa (khóa mới, hoặc khóa cũ đã hết
 * hạn nên bị ghi đè), false nếu khóa còn hiệu lực của request khác.
 *
 * Một câu `INSERT ... ON CONFLICT DO UPDATE ... WHERE` là nguyên tử: 50 request đồng thời cùng
 * khóa thì Postgres cho đúng một request ghi, các request kia chờ nó commit rồi thấy 0 dòng.
 * `created_at` phải đặt lại khi ghi đè: không thì khóa vừa trỏ sang sự kiện mới vẫn bị coi là
 * hết hạn và mỗi lần gửi lại lại tạo thêm một sự kiện.
 */
async function claimKey(
  client: pg.PoolClient,
  event: NewEvent,
  claim: IdempotencyClaim,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO idempotency_keys (app_id, key, event_id, request_hash, created_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (app_id, key) DO UPDATE SET
       event_id = EXCLUDED.event_id,
       request_hash = EXCLUDED.request_hash,
       created_at = EXCLUDED.created_at
     WHERE idempotency_keys.created_at < $6`,
    [
      idToUuid(event.appId),
      claim.key,
      idToUuid(event.id),
      claim.requestHash,
      event.createdAt,
      claim.expiresBefore,
    ],
  );
  return rowCount === 1;
}

/**
 * Đọc khóa đang giữ chỗ để phân loại: cùng hash là `duplicate` (trả sự kiện cũ), khác hash là
 * `conflict`. Không ghi gì nên transaction kết thúc rỗng.
 *
 * Không thấy dòng nào chỉ xảy ra nếu job xóa dữ liệu cũ vừa dọn khóa này giữa hai câu lệnh;
 * ném lỗi để App gửi lại (an toàn vì lần gửi lại sẽ thấy khóa trống) thay vì đoán kết quả.
 */
async function readExistingKey(
  client: pg.PoolClient,
  appId: Id<'app'>,
  claim: IdempotencyClaim,
): Promise<IngestOutcome> {
  const { rows } = await client.query<ExistingKeyRow>(
    `SELECT k.request_hash, e.id AS event_id, e.created_at AS event_created_at
     FROM idempotency_keys k JOIN events e ON e.id = k.event_id
     WHERE k.app_id = $1 AND k.key = $2`,
    [idToUuid(appId), claim.key],
  );
  const existing = rows[0];
  if (!existing) throw new Error('idempotency key disappeared during ingest');
  if (!existing.request_hash.equals(claim.requestHash)) {
    return { status: 'conflict' };
  }
  return {
    status: 'duplicate',
    eventId: idFromUuid('event', existing.event_id),
    createdAt: existing.event_created_at,
  };
}

/**
 * Ghi sự kiện. `dispatched_at` để rỗng: chưa tạo delivery nào, dispatcher làm sau rồi mới đánh dấu.
 * Payload gửi dạng chuỗi JSON rồi ép `::jsonb`, để `pg` không tự đổi object theo cách khác.
 */
async function insertEvent(
  client: pg.PoolClient,
  event: NewEvent,
): Promise<void> {
  await client.query(
    `INSERT INTO events (id, app_id, customer_id, type, payload, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      idToUuid(event.id),
      idToUuid(event.appId),
      event.customerId,
      event.type,
      JSON.stringify(event.payload),
      event.createdAt,
    ],
  );
}

/** Ghi dòng outbox: lời nhắc cho relay rằng sự kiện này chưa được chuyển sang hàng đợi (D-06). */
async function insertOutbox(
  client: pg.PoolClient,
  event: NewEvent,
): Promise<void> {
  await client.query(
    'INSERT INTO outbox (event_id, created_at) VALUES ($1, $2)',
    [idToUuid(event.id), event.createdAt],
  );
}

/** Đổi một dòng `events` sang `EventSummary`; UUID thành TypeID (DAT-03). */
function toSummary(row: EventRow): EventSummary {
  return {
    id: idFromUuid('event', row.id),
    customerId: row.customer_id,
    type: row.type,
    createdAt: row.created_at,
  };
}
