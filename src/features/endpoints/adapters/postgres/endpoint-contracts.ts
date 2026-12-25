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
import { clientOf } from '../../../../adapters/postgres/transaction.js';

/** Các cột của `endpoints` cần để gửi webhook, như `pg` trả về. */
interface TargetRow {
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_secret_expires_at: Date | null;
  deleted_at: Date | null;
  disabled_at: Date | null;
}

/**
 * Hiện thực mọi contract mà module endpoints mở cho module khác, trên bảng `endpoints`.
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
  constructor(private readonly pool: pg.Pool) {}

  /** Dùng chỉ mục `endpoints_by_customer`; `$3 = ANY(event_types)`: loại sự kiện nằm trong mảng. */
  async findSubscribed(
    query: SubscriptionQuery,
    tx: Transaction,
  ): Promise<Id<'endpoint'>[]> {
    const { rows } = await clientOf(tx).query<{ id: string }>(
      `SELECT id FROM endpoints
       WHERE app_id = $1 AND customer_id = $2
         AND deleted_at IS NULL AND disabled_at IS NULL
         AND $3 = ANY(event_types)`,
      [idToUuid(query.appId), query.customerId, query.type],
    );
    return rows.map((row) => idFromUuid('endpoint', row.id));
  }

  /**
   * Không lọc `deleted_at`, `disabled_at` trong SQL: bên gọi cần biết vì sao không gửi được nữa, chứ
   * không chỉ "không tìm thấy".
   */
  async findTarget(id: Id<'endpoint'>): Promise<EndpointTarget | null> {
    const { rows } = await this.pool.query<TargetRow>(
      `SELECT url, secret, previous_secret, previous_secret_expires_at, deleted_at, disabled_at
       FROM endpoints WHERE id = $1`,
      [idToUuid(id)],
    );
    const row = rows[0];
    if (!row) return null;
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

  /**
   * Cập nhật `first_failure_at`, chỉ khi giá trị đổi (RTY-10). Không ghi thừa để 200 delivery cùng
   * endpoint không tranh nhau khóa dòng endpoint mỗi lần.
   */
  async recordOutcome(
    id: Id<'endpoint'>,
    outcome: { succeeded: boolean; at: Date },
    tx: Transaction,
  ): Promise<void> {
    if (outcome.succeeded) {
      await clientOf(tx).query(
        `UPDATE endpoints SET first_failure_at = NULL
         WHERE id = $1 AND first_failure_at IS NOT NULL`,
        [idToUuid(id)],
      );
      return;
    }
    await clientOf(tx).query(
      `UPDATE endpoints SET first_failure_at = $2
       WHERE id = $1 AND first_failure_at IS NULL`,
      [idToUuid(id), outcome.at],
    );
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
