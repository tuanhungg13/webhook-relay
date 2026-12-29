import type pg from 'pg';
import { type Id, idFromUuid, idToUuid } from '../../../../core/id.js';
import type {
  EndpointHealth,
  EndpointOwnership,
  EndpointSubscriptions,
  EndpointTarget,
  EndpointTargetReader,
  SubscriptionQuery,
} from '../../contract/endpoints.contract.js';
import type { Transaction } from '../../../../platform/transaction.js';
import {
  createPostgresBatcher,
  TransactionBatcher,
} from '../../../../adapters/postgres/batching.js';

/** Các cột của `endpoints` cần để gửi webhook, như `pg` trả về. */
interface TargetRow {
  id: string;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_secret_expires_at: Date | null;
  deleted_at: Date | null;
  disabled_at: Date | null;
}

/** Một lần báo kết quả gửi cho endpoint. */
interface EndpointOutcome {
  id: Id<'endpoint'>;
  succeeded: boolean;
  at: Date;
}

/**
 * Hiện thực mọi contract mà module endpoints mở cho module khác, trên bảng `endpoints`. Các lời gọi cùng
 * lúc của `dispatcher` và `worker` được gom lô (D-32).
 *
 * Tách khỏi `PostgresEndpointStore` (phục vụ API quản lý endpoint): hai bên đổi vì lý do khác
 * nhau, và ở đây có hàm trả secret nên chỉ nơi thật sự cần mới được lắp vào.
 */
export class PostgresEndpointContracts
  implements
    EndpointSubscriptions,
    EndpointTargetReader,
    EndpointHealth,
    EndpointOwnership
{
  private readonly subscriptions = createPostgresBatcher(
    (queries: SubscriptionQuery[]) => this.findAllSubscribed(queries),
  );
  private readonly targets = createPostgresBatcher((ids: Id<'endpoint'>[]) =>
    this.findTargets(ids),
  );
  private readonly outcomes = new TransactionBatcher<EndpointOutcome>(
    recordOutcomes,
  );

  constructor(private readonly pool: pg.Pool) {}

  /** Xem `findAllSubscribed`. */
  findSubscribed(query: SubscriptionQuery): Promise<Id<'endpoint'>[]> {
    return this.subscriptions.call(query);
  }

  /** Xem `findTargets`. */
  findTarget(id: Id<'endpoint'>): Promise<EndpointTarget | null> {
    return this.targets.call(id);
  }

  /** Xem `recordOutcomes`. */
  recordOutcome(
    id: Id<'endpoint'>,
    outcome: { succeeded: boolean; at: Date },
    tx: Transaction,
  ): Promise<void> {
    return this.outcomes.call(tx, { id, ...outcome });
  }

  /**
   * Endpoint khớp của nhiều câu hỏi. `WITH ORDINALITY` đánh số từng câu hỏi (từ 1) để biết dòng nào trả lời
   * cho ai. Dùng chỉ mục `endpoints_by_customer`; `= ANY(event_types)`: loại sự kiện nằm trong mảng.
   */
  private async findAllSubscribed(
    queries: SubscriptionQuery[],
  ): Promise<Id<'endpoint'>[][]> {
    // `n` kiểu bigint được `pg` trả về dạng chuỗi nên ép về `int`.
    const { rows } = await this.pool.query<{ n: number; id: string }>(
      `SELECT q.n::int AS n, e.id
       FROM unnest($1::uuid[], $2::text[], $3::text[])
         WITH ORDINALITY AS q(app_id, customer_id, type, n)
       JOIN endpoints e ON e.app_id = q.app_id AND e.customer_id = q.customer_id
       WHERE e.deleted_at IS NULL AND e.disabled_at IS NULL
         AND q.type = ANY(e.event_types)`,
      [
        queries.map((query) => idToUuid(query.appId)),
        queries.map((query) => query.customerId),
        queries.map((query) => query.type),
      ],
    );
    const found: Id<'endpoint'>[][] = queries.map(() => []);
    for (const row of rows)
      found[row.n - 1]!.push(idFromUuid('endpoint', row.id));
    return found;
  }

  /**
   * Không lọc `deleted_at`, `disabled_at` trong SQL: bên gọi cần biết vì sao không gửi được nữa, chứ
   * không chỉ "không tìm thấy".
   */
  private async findTargets(
    ids: Id<'endpoint'>[],
  ): Promise<(EndpointTarget | null)[]> {
    const { rows } = await this.pool.query<TargetRow>(
      `SELECT id, url, secret, previous_secret, previous_secret_expires_at, deleted_at, disabled_at
       FROM endpoints WHERE id = ANY($1::uuid[])`,
      [ids.map(idToUuid)],
    );
    const found = new Map(rows.map((row) => [row.id, toTarget(row)]));
    return ids.map((id) => found.get(idToUuid(id)) ?? null);
  }

  /** Tra bằng khóa chính; tính cả endpoint đã xóa mềm. */
  async endpointBelongsToApp(
    appId: Id<'app'>,
    id: Id<'endpoint'>,
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM endpoints WHERE id = $1 AND app_id = $2',
      [idToUuid(id), idToUuid(appId)],
    );
    return rowCount === 1;
  }
}

/** Đổi một dòng sang `EndpointTarget`; đã xóa hay tắt thì không kèm secret. */
function toTarget(row: TargetRow): EndpointTarget {
  if (row.deleted_at) return { status: 'deleted' };
  if (row.disabled_at) return { status: 'disabled' };
  return {
    status: 'active',
    url: row.url,
    secret: row.secret,
    previousSecret: row.previous_secret,
    previousSecretExpiresAt: row.previous_secret_expires_at,
  };
}

/** Kết quả gộp của nhiều lần báo cho một endpoint. */
interface NetOutcome {
  /** Có lần thành công, tức là mốc lỗi đang lưu bị xóa. */
  cleared: boolean;
  /** Lần lỗi đầu tiên sau lần thành công cuối; null nếu không có. */
  failedAt: Date | null;
}

/** Gộp các lần báo của từng endpoint theo đúng thứ tự, sao cho ghi một lần cũng ra kết quả như ghi lần lượt. */
function netOutcomes(outcomes: EndpointOutcome[]): Map<string, NetOutcome> {
  const net = new Map<string, NetOutcome>();
  for (const { id, succeeded, at } of outcomes) {
    const key = idToUuid(id);
    const before = net.get(key) ?? { cleared: false, failedAt: null };
    net.set(
      key,
      succeeded
        ? { cleared: true, failedAt: null }
        : { ...before, failedAt: before.failedAt ?? at },
    );
  }
  return net;
}

/**
 * Cập nhật `first_failure_at` (RTY-10): giữ mốc lỗi đầu tiên, thành công thì xóa. Chỉ khóa và ghi dòng mà giá
 * trị thật sự đổi, để hàng trăm delivery cùng endpoint không tranh nhau một dòng. Khóa theo thứ tự ID thì hai
 * `worker` không chờ vòng nhau (deadlock).
 *
 * Hai điều dễ làm hỏng khi sửa hàm này (D-36, đều đã đo):
 * - `FOR NO KEY UPDATE` chứ KHÔNG phải `FOR UPDATE`: cả hai đều ngăn hai `worker` cùng sửa một dòng, nhưng
 *   `FOR UPDATE` còn chặn bước kiểm khóa ngoại khi `dispatcher` tạo delivery tới endpoint này. Lúc đông mà
 *   nhiều endpoint cùng chập chờn thì fan-out của mọi khách đứng lại.
 * - Khóa và ghi là HAI câu. Gộp thành một câu thì các `worker` vẫn chờ vòng nhau khi `dispatcher` đang tạo
 *   delivery tới cùng endpoint, dù đã khóa đúng thứ tự.
 */
async function recordOutcomes(
  client: pg.PoolClient,
  outcomes: EndpointOutcome[],
): Promise<void> {
  const net = [...netOutcomes(outcomes)];
  // 1. Khóa các dòng phải đổi. Endpoint ổn định thì không có dòng nào, và hàm dừng ở đây.
  const { rows: changed } = await client.query<{
    id: string;
    failed_at: Date | null;
  }>(
    `SELECT e.id, o.failed_at
     FROM unnest($1::uuid[], $2::boolean[], $3::timestamptz[]) AS o(id, cleared, failed_at)
     JOIN endpoints e ON e.id = o.id
     WHERE CASE WHEN o.cleared THEN e.first_failure_at IS DISTINCT FROM o.failed_at
       ELSE e.first_failure_at IS NULL END
     ORDER BY e.id
     FOR NO KEY UPDATE OF e`,
    [
      net.map(([id]) => id),
      net.map(([, { cleared }]) => cleared),
      net.map(([, { failedAt }]) => failedAt),
    ],
  );
  if (changed.length === 0) return;
  // 2. Ghi đúng những dòng đã khóa. Không xét lại điều kiện ở đây: dòng khác có thể vừa thành khớp, và sửa nó
  //    là khóa thêm một dòng ngoài thứ tự.
  await client.query(
    `UPDATE endpoints SET first_failure_at = changed.failed_at
     FROM unnest($1::uuid[], $2::timestamptz[]) AS changed(id, failed_at)
     WHERE endpoints.id = changed.id`,
    [changed.map(({ id }) => id), changed.map((row) => row.failed_at)],
  );
}
