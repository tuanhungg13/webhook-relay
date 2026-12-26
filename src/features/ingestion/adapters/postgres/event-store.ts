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
import { createPostgresBatcher } from '../../../../adapters/postgres/batching.js';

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
  app_id: string;
  key: string;
  request_hash: Buffer;
  event_id: string;
  event_created_at: Date;
}

/** Một lần gửi sự kiện đang đợi ghi. */
interface QueuedIngest {
  event: NewEvent;
  idempotency: IdempotencyClaim | null;
  /** Payload đã đổi ra chuỗi đúng một lần: vừa để ghi, vừa để biết lô nặng bao nhiêu. */
  payloadJson: string;
}

/** Hỏi khóa idempotency đang trỏ tới sự kiện nào. */
interface KeyLookup {
  appId: Id<'app'>;
  claim: IdempotencyClaim;
}

/**
 * Tổng độ dài payload tối đa của một lô (khoảng 4 MB). Payload được phép tới 256 KiB, nên chỉ giới hạn số
 * lượng thì một lô có thể tới hơn 30 MB.
 */
const MAX_BATCH_PAYLOAD_CHARS = 4 * 1024 * 1024;

/**
 * Hiện thực port `EventStore` bằng Postgres (bảng `events`, `idempotency_keys`, `outbox`).
 * TypeID đổi sang UUID ở đây (DAT-03); giá trị truyền qua tham số `$n` để chống SQL injection.
 */
export class PostgresEventStore implements EventStore {
  /** Ghi theo lô (D-32): mọi sự kiện tới cùng lúc đi chung một câu lệnh và một lần chờ ghi đĩa. */
  private readonly inserts = createPostgresBatcher(
    (items: QueuedIngest[]) => insertEvents(this.pool, items),
    { of: (item) => item.payloadJson.length, max: MAX_BATCH_PAYLOAD_CHARS },
  );
  /** Tra khóa đã có, cũng theo lô: App gửi lại hàng loạt sau một lần lỗi mạng thì chỗ này mới đông. */
  private readonly keyLookups = createPostgresBatcher((lookups: KeyLookup[]) =>
    readExistingKeys(this.pool, lookups),
  );

  constructor(private readonly pool: pg.Pool) {}

  /**
   * Nhận sự kiện: ghi khóa idempotency, sự kiện và outbox trong một câu lệnh, tức là một transaction
   * (ING-02). Chỉ trả về sau khi đã commit.
   *
   * Khóa còn hiệu lực của lần gửi khác thì không ghi gì, rồi đọc khóa đó để biết là gửi lại hay xung đột.
   * Đọc ở câu lệnh RIÊNG: bên thắng có thể vừa commit xong, câu lệnh cũ không thấy được dữ liệu đó.
   */
  async ingest(input: {
    event: NewEvent;
    idempotency: IdempotencyClaim | null;
  }): Promise<IngestOutcome> {
    const { event, idempotency } = input;
    const created = await this.inserts.call({
      event,
      idempotency,
      payloadJson: JSON.stringify(event.payload),
    });
    if (created) return { status: 'created' };
    const outcome = await this.keyLookups.call({
      appId: event.appId,
      claim: idempotency!, // không có khóa thì luôn được tạo
    });
    // Chỉ xảy ra nếu job xóa dữ liệu cũ vừa dọn khóa này giữa hai câu lệnh; ném lỗi để App gửi lại (lần
    // sau sẽ thấy khóa trống) thay vì đoán kết quả.
    if (!outcome) throw new Error('idempotency key disappeared during ingest');
    return outcome;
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
 * Câu ghi cả lô (spec 06). Ba phần:
 * - `k`: giữ khóa idempotency TRƯỚC (ING-03.6). `ON CONFLICT DO UPDATE ... WHERE` là nguyên tử: 50 request
 *   cùng khóa thì đúng một request giữ được, các request kia chờ nó commit rồi thấy 0 dòng. Khóa hết hạn thì
 *   bị ghi đè, và `created_at` phải đặt lại, không thì mỗi lần gửi lại lại tạo thêm một sự kiện.
 * - `e`: chỉ ghi sự kiện không có khóa hoặc đã giữ được khóa. Khóa ngoại từ khóa tới sự kiện được hoãn tới
 *   COMMIT nên thứ tự này hợp lệ. `dispatched_at` để rỗng: dispatcher làm xong mới đánh dấu.
 * - Phần cuối: ghi outbox, lời nhắc cho relay rằng sự kiện chưa được chuyển sang hàng đợi (D-06).
 *
 * Payload gửi dạng chuỗi rồi ép `::jsonb`, để `pg` không tự đổi object theo cách khác.
 */
const INSERT_EVENTS_SQL = `
  WITH input AS (
    SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[],
      $6::timestamptz[], $7::text[], $8::bytea[], $9::timestamptz[])
      AS t(id, app_id, customer_id, type, payload, created_at, key, request_hash, expires_before)
  ), k AS (
    INSERT INTO idempotency_keys AS held (app_id, key, event_id, request_hash, created_at)
    SELECT app_id, key, id, request_hash, created_at FROM input WHERE key IS NOT NULL
    ON CONFLICT (app_id, key) DO UPDATE SET
      event_id = EXCLUDED.event_id,
      request_hash = EXCLUDED.request_hash,
      created_at = EXCLUDED.created_at
    WHERE held.created_at < (
      SELECT expires_before FROM input WHERE app_id = held.app_id AND key = held.key)
    RETURNING event_id
  ), e AS (
    INSERT INTO events (id, app_id, customer_id, type, payload, created_at)
    SELECT id, app_id, customer_id, type, payload::jsonb, created_at FROM input
    WHERE key IS NULL OR id IN (SELECT event_id FROM k)
    RETURNING id, created_at
  )
  INSERT INTO outbox (event_id, created_at) SELECT id, created_at FROM e
  RETURNING event_id`;

/** Khóa idempotency chỉ có nghĩa trong một app. ID không chứa dấu cách nên ghép kiểu này không thể nhầm. */
function keyOf(appId: Id<'app'>, key: string): string {
  return `${appId} ${key}`;
}

/**
 * Bỏ các lần gửi trùng khóa trong cùng một lô, giữ lần đầu: một câu `INSERT` không được đụng cùng một dòng
 * hai lần. Rồi xếp theo khóa: mọi tiến trình khóa dòng theo cùng một thứ tự thì hai lô không chờ vòng nhau
 * (deadlock).
 */
function firstPerKey(items: QueuedIngest[]): QueuedIngest[] {
  const byKey = new Map<string, QueuedIngest>();
  for (const item of items) {
    const { event, idempotency } = item;
    // Không có khóa thì dùng chính ID sự kiện: không bao giờ trùng.
    const key = keyOf(event.appId, idempotency?.key ?? event.id);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, item]) => item);
}

/** Ghi một lô; trả về từng lần gửi có tạo ra sự kiện mới không (xem `INSERT_EVENTS_SQL`). */
async function insertEvents(
  pool: pg.Pool,
  items: QueuedIngest[],
): Promise<boolean[]> {
  const rows = firstPerKey(items);
  const events = rows.map(({ event }) => event);
  const claims = rows.map(({ idempotency }) => idempotency);
  const result = await pool.query<{ event_id: string }>(INSERT_EVENTS_SQL, [
    events.map((event) => idToUuid(event.id)),
    events.map((event) => idToUuid(event.appId)),
    events.map((event) => event.customerId),
    events.map((event) => event.type),
    rows.map(({ payloadJson }) => payloadJson),
    events.map((event) => event.createdAt),
    claims.map((claim) => claim?.key ?? null),
    claims.map((claim) => claim?.requestHash ?? null),
    claims.map((claim) => claim?.expiresBefore ?? null),
  ]);
  const created = new Set(result.rows.map((row) => row.event_id));
  return items.map(({ event }) => created.has(idToUuid(event.id)));
}

/**
 * Đọc các khóa đang giữ chỗ để phân loại: cùng hash là `duplicate` (trả sự kiện cũ), khác hash là
 * `conflict`; khóa không còn thì null.
 */
async function readExistingKeys(
  pool: pg.Pool,
  lookups: KeyLookup[],
): Promise<(IngestOutcome | null)[]> {
  const { rows } = await pool.query<ExistingKeyRow>(
    `SELECT k.app_id, k.key, k.request_hash, e.id AS event_id, e.created_at AS event_created_at
     FROM idempotency_keys k JOIN events e ON e.id = k.event_id
     WHERE (k.app_id, k.key) IN (SELECT * FROM unnest($1::uuid[], $2::text[]))`,
    [
      lookups.map(({ appId }) => idToUuid(appId)),
      lookups.map(({ claim }) => claim.key),
    ],
  );
  const held = new Map(
    rows.map((row) => [keyOf(idFromUuid('app', row.app_id), row.key), row]),
  );
  return lookups.map(({ appId, claim }) => {
    const existing = held.get(keyOf(appId, claim.key));
    if (!existing) return null;
    if (!existing.request_hash.equals(claim.requestHash)) {
      return { status: 'conflict' };
    }
    return {
      status: 'duplicate',
      eventId: idFromUuid('event', existing.event_id),
      createdAt: existing.event_created_at,
    };
  });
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
