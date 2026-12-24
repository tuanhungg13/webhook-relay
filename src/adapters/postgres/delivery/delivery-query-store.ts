import type pg from 'pg';
import {
  type AttemptErrorLabel,
  DELIVERY_STATUSES,
  type DeliveryFailedReason,
  type DeliveryStatus,
} from '../../../core/delivery-state.js';
import { type Id, idFromUuid, idToUuid } from '../../../core/id.js';
import type {
  AttemptRecord,
  DeliveryListQuery,
  DeliveryQueryStore,
  DeliverySummary,
} from '../../../features/delivery/ports/delivery-query-store.port.js';
import type {
  EventDeliveries,
  EventDelivery,
} from '../../../features/ingestion/contract/ingestion.contract.js';

/** Các cột của `deliveries` mà App được xem; không có cột lease, cổng, trace (WRK-09). */
const DELIVERY_COLUMNS = `id, event_id, endpoint_id, status, failed_reason, attempt_count,
  next_attempt_at, last_error, created_at, updated_at`;

/** Thứ tự "mới nhất trước" của mọi danh sách, khớp phần cuối chỉ mục `deliveries_by_endpoint`. */
const NEWEST_FIRST = 'ORDER BY created_at DESC, id DESC';

/** Một dòng `deliveries` (các cột trong `DELIVERY_COLUMNS`) như `pg` trả về. */
interface DeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: DeliveryStatus;
  failed_reason: DeliveryFailedReason | null;
  attempt_count: number;
  next_attempt_at: Date;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Một dòng `attempts` như `pg` trả về. */
interface AttemptRow {
  id: string;
  attempt_number: number;
  started_at: Date;
  duration_ms: number;
  http_status: number | null;
  response_snippet: string | null;
  error: AttemptErrorLabel | null;
}

/**
 * Hiện thực port `DeliveryQueryStore` bằng Postgres (bảng `deliveries`, `attempts`), và contract
 * `EventDeliveries` mà module ingestion cần khi hiện chi tiết sự kiện.
 *
 * Bảng `deliveries` không có cột `app_id`, nên các câu ở đây KHÔNG kiểm app; use case kiểm qua
 * contract của endpoints và ingestion (API-04, ARCH-18).
 */
export class PostgresDeliveryQueryStore
  implements DeliveryQueryStore, EventDeliveries
{
  constructor(private readonly pool: pg.Pool) {}

  /** Tra bằng khóa chính. */
  async findById(id: Id<'delivery'>): Promise<DeliverySummary | null> {
    const { rows } = await this.pool.query<DeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS} FROM deliveries WHERE id = $1`,
      [idToUuid(id)],
    );
    return rows[0] ? toSummary(rows[0]) : null;
  }

  /** Đọc theo thứ tự có sẵn của chỉ mục UNIQUE `(delivery_id, attempt_number)`. */
  async listAttempts(id: Id<'delivery'>): Promise<AttemptRecord[]> {
    const { rows } = await this.pool.query<AttemptRow>(
      `SELECT id, attempt_number, started_at, duration_ms, http_status, response_snippet, error
       FROM attempts WHERE delivery_id = $1 ORDER BY attempt_number`,
      [idToUuid(id)],
    );
    return rows.map(toAttempt);
  }

  /**
   * Danh sách mới nhất trước, phân trang kiểu keyset (lấy các dòng "nhỏ hơn" dòng cuối trang
   * trước, không dùng OFFSET nên trang sâu vẫn nhanh). Theo sự kiện thì một câu; chỉ theo
   * endpoint thì mỗi trạng thái một nhánh.
   *
   * Vị trí `query.after` truyền vào dưới dạng tham số: đặt câu tra cursor vào CTE rồi join thì
   * Postgres không dùng nó để seek trên chỉ mục (đo ở lát 7, sự thật #4).
   */
  async list(query: DeliveryListQuery): Promise<DeliverySummary[]> {
    const sql = new SqlParams();
    const { eventId, endpointId } = query;
    let text: string;
    if (eventId) text = byEventSql(sql, query, eventId);
    else if (endpointId) text = byEndpointSql(sql, query, endpointId);
    // Kiểu `DeliveryScope` đã cấm thiếu cả hai; TypeScript không tự suy ra được điều đó ở đây.
    else throw new Error('delivery list query needs endpointId or eventId');
    const { rows } = await this.pool.query<DeliveryRow>(text, sql.values);
    return rows.map(toSummary);
  }

  /** Delivery tóm tắt của một sự kiện, trên chỉ mục `UNIQUE (event_id, endpoint_id)`. */
  async listByEvent(eventId: Id<'event'>): Promise<EventDelivery[]> {
    const { rows } = await this.pool.query<
      Pick<DeliveryRow, 'id' | 'endpoint_id' | 'status' | 'attempt_count'>
    >(
      `SELECT id, endpoint_id, status, attempt_count FROM deliveries
       WHERE event_id = $1 ORDER BY id`,
      [idToUuid(eventId)],
    );
    return rows.map((row) => ({
      id: idFromUuid('delivery', row.id),
      endpointId: idFromUuid('endpoint', row.endpoint_id),
      status: row.status,
      attemptCount: row.attempt_count,
    }));
  }
}

/**
 * Gom tham số của một câu SQL: `add` cất giá trị và trả chỗ giữ `$n::kiểu` tương ứng (`$n` là
 * tham số thứ n, giá trị gửi riêng nên không bao giờ bị ghép vào chuỗi SQL, chống SQL injection).
 * Ép kiểu rõ để Postgres biết kiểu của tham số dùng ở nhiều nhánh.
 */
class SqlParams {
  readonly values: unknown[] = [];

  /** Cất `value`, trả `$n::type`. */
  add(value: unknown, type: string): string {
    this.values.push(value);
    return `$${this.values.length}::${type}`;
  }
}

/**
 * Điều kiện dùng chung cho mọi cách lọc: `failed_reason` (nếu lọc) và vị trí `after` (nếu có).
 * Chỉ thêm điều kiện khi cần, không dùng `$n IS NULL OR ...`, để kế hoạch chạy luôn có điều kiện
 * seek nằm trong chỉ mục.
 */
function sharedConditions(sql: SqlParams, query: DeliveryListQuery): string[] {
  const conditions: string[] = [];
  if (query.failedReason) {
    conditions.push(
      `failed_reason = ${sql.add(query.failedReason, 'delivery_failed_reason')}`,
    );
  }
  if (query.after) {
    const { createdAt, id } = query.after;
    // So sánh cả cặp (thời gian, ID): các delivery cùng `created_at` (cùng một sự kiện) vẫn
    // được xếp và cắt trang đúng nhờ ID.
    conditions.push(
      `(created_at, id) < (${sql.add(createdAt, 'timestamptz')}, ${sql.add(idToUuid(id), 'uuid')})`,
    );
  }
  return conditions;
}

/**
 * Câu lọc theo sự kiện: một câu trên chỉ mục `UNIQUE (event_id, endpoint_id)`. Mỗi sự kiện chỉ
 * có vài delivery (số endpoint của một customer) nên sắp xếp trong bộ nhớ không đáng kể.
 */
function byEventSql(
  sql: SqlParams,
  query: DeliveryListQuery,
  eventId: Id<'event'>,
): string {
  const conditions = [`event_id = ${sql.add(idToUuid(eventId), 'uuid')}`];
  if (query.endpointId) {
    conditions.push(
      `endpoint_id = ${sql.add(idToUuid(query.endpointId), 'uuid')}`,
    );
  }
  if (query.status) {
    conditions.push(`status = ${sql.add(query.status, 'delivery_status')}`);
  }
  conditions.push(...sharedConditions(sql, query));
  return `SELECT ${DELIVERY_COLUMNS} FROM deliveries
    WHERE ${conditions.join(' AND ')}
    ${NEWEST_FIRST} LIMIT ${sql.add(query.limit, 'int')}`;
}

/**
 * Câu lọc chỉ theo endpoint: mỗi trạng thái cần xem một nhánh, ghép bằng `UNION ALL`.
 *
 * Vì sao không viết một câu: chỉ mục là `(endpoint_id, status, created_at DESC, id DESC)`, cột
 * `status` đứng giữa nên một câu "mọi trạng thái, mới nhất trước" không đọc được thứ tự sẵn từ
 * chỉ mục và Postgres quét cả bảng (50 ms trên 220.000 dòng). Mỗi nhánh cố định một trạng thái
 * thì đọc thẳng thứ tự từ chỉ mục và dừng sau `limit` dòng; Postgres ghép các nhánh đã có thứ tự
 * bằng Merge Append (0,29 ms). `LIMIT` đặt ở cả từng nhánh và ngoài cùng.
 */
function byEndpointSql(
  sql: SqlParams,
  query: DeliveryListQuery,
  endpointId: Id<'endpoint'>,
): string {
  const endpoint = sql.add(idToUuid(endpointId), 'uuid');
  const limit = sql.add(query.limit, 'int');
  const shared = sharedConditions(sql, query);
  const branches = statusesToScan(query).map((status) => {
    const conditions = [
      `endpoint_id = ${endpoint}`,
      `status = ${sql.add(status, 'delivery_status')}`,
      ...shared,
    ];
    return `(SELECT ${DELIVERY_COLUMNS} FROM deliveries
      WHERE ${conditions.join(' AND ')} ${NEWEST_FIRST} LIMIT ${limit})`;
  });
  // Bọc trong một subquery: chỉ có một nhánh thì `(SELECT ... ORDER BY) ORDER BY` là sai cú pháp.
  // Postgres gỡ lớp bọc này khi lập kế hoạch nên vẫn ra Merge Append.
  return `SELECT * FROM (${branches.join(' UNION ALL ')}) AS d
    ${NEWEST_FIRST} LIMIT ${limit}`;
}

/**
 * Các trạng thái cần một nhánh: chỉ trạng thái được lọc; lọc `failed_reason` thì chỉ `failed`
 * (lý do chỉ có khi `failed`); không lọc gì thì mọi trạng thái trong `DELIVERY_STATUSES`.
 */
function statusesToScan(query: DeliveryListQuery): readonly DeliveryStatus[] {
  if (query.status) return [query.status];
  if (query.failedReason) return ['failed'];
  return DELIVERY_STATUSES;
}

/** Đổi một dòng `deliveries` sang `DeliverySummary`; UUID thành TypeID (DAT-03). */
function toSummary(row: DeliveryRow): DeliverySummary {
  return {
    id: idFromUuid('delivery', row.id),
    eventId: idFromUuid('event', row.event_id),
    endpointId: idFromUuid('endpoint', row.endpoint_id),
    status: row.status,
    failedReason: row.failed_reason,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Đổi một dòng `attempts` sang `AttemptRecord`. */
function toAttempt(row: AttemptRow): AttemptRecord {
  return {
    id: idFromUuid('attempt', row.id),
    attemptNumber: row.attempt_number,
    startedAt: row.started_at,
    durationMs: row.duration_ms,
    httpStatus: row.http_status,
    responseSnippet: row.response_snippet,
    error: row.error,
  };
}
