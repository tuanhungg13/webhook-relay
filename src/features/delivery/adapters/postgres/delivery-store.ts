import type pg from 'pg';
import { maxExpiredInBatch } from '../../domain/claim-batch.js';
import { idFromUuid, idToUuid } from '../../../../core/id.js';
import type {
  ClaimDueInput,
  ClaimedDelivery,
  DeliveryStore,
  FailForEndpointInput,
  GuardedWriteResult,
  RecordAttemptInput,
} from '../../ports/delivery-store.port.js';
import type { TransactionStep } from '../../../../platform/transaction.js';
import { createPostgresBatcher } from '../../../../adapters/postgres/batching.js';
import {
  runSteps,
  toTransaction,
  withTransaction,
} from '../../../../adapters/postgres/transaction.js';

/** Một lời gọi `recordAttempt` đang đợi ghi. */
interface AttemptWrite {
  claim: ClaimedDelivery;
  input: RecordAttemptInput;
  onRecorded: TransactionStep;
}

/** Một dòng `deliveries` vừa giành quyền, như `RETURNING` trả về. */
interface ClaimRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  lease_token: string;
  attempt_count: number;
}

/**
 * Câu giành quyền (spec 07 bước 1, D-23). Ba CTE (`WITH` = bảng tạm đặt tên trong một câu):
 * - `expired`: `in_flight` quá lease (worker cũ chết), tối đa nửa lô ($4) để tin độc không
 *   bỏ đói delivery mới; giai đoạn 2 chuyển phần này về reconciler R1.
 * - `due`: `pending` đã đến hạn, cho sớm 1 giây vì lệch đồng hồ.
 * - `picked`: ghép hai nguồn, lấy tối đa $3.
 * `FOR UPDATE SKIP LOCKED` khóa dòng được chọn và bỏ qua dòng worker khác đang khóa, nên hai
 * worker không bao giờ giành cùng một delivery (WRK-02). Postgres không cho `FOR UPDATE` đứng
 * thẳng trong `UNION` nên phải tách CTE. Mỗi CTE đi đúng chỉ mục một phần của nó
 * (`deliveries_in_flight_lease`, `deliveries_pending_due`). `gen_random_uuid()` sinh mã giữ
 * quyền mới mỗi lần giành (WRK-09); "bây giờ" ($1) lấy từ đồng hồ ứng dụng (DAT-22).
 */
const CLAIM_SQL = `
  WITH expired AS (
    SELECT id FROM deliveries
    WHERE status = 'in_flight' AND lease_until < $1
    ORDER BY lease_until LIMIT $4
    FOR UPDATE SKIP LOCKED
  ), due AS (
    SELECT id FROM deliveries
    WHERE status = 'pending' AND next_attempt_at <= $1::timestamptz + interval '1 second'
    ORDER BY next_attempt_at LIMIT $3
    FOR UPDATE SKIP LOCKED
  ), picked AS (
    SELECT id FROM expired UNION ALL SELECT id FROM due LIMIT $3
  )
  UPDATE deliveries d
  SET status = 'in_flight', lease_until = $2, lease_token = gen_random_uuid(), updated_at = $1
  FROM picked WHERE d.id = picked.id
  RETURNING d.id, d.event_id, d.endpoint_id, d.lease_token, d.attempt_count`;

/**
 * Hiện thực port `DeliveryStore` bằng Postgres. Mọi thao tác ghi sau khi giành quyền có điều kiện
 * `lease_token = mã của mình` (WRK-09); 0 dòng = mất quyền. Mọi trạng thái sau `in_flight` đều xóa
 * `lease_until`, `lease_token`.
 *
 * KHÔNG thêm `status = 'in_flight'` vào điều kiện: CHECK của bảng đã bảo đảm có `lease_token` khi và chỉ khi
 * `in_flight`, còn viết ra thì Postgres dùng chỉ mục một phần `deliveries_in_flight_lease` thay cho khóa
 * chính, và mỗi lần ghi phải dò mọi delivery đang gửi (đã đo).
 */
export class PostgresDeliveryStore implements DeliveryStore {
  private readonly attemptWrites = createPostgresBatcher(
    (items: AttemptWrite[]) => this.recordAll(items),
  );

  constructor(private readonly pool: pg.Pool) {}

  /** Giành quyền một lô bằng đúng một câu lệnh (tự commit); xem `CLAIM_SQL`. */
  async claimDue(input: ClaimDueInput): Promise<ClaimedDelivery[]> {
    const { now, leaseUntil, limit } = input;
    const { rows } = await this.pool.query<ClaimRow>(CLAIM_SQL, [
      now,
      leaseUntil,
      limit,
      maxExpiredInBatch(limit),
    ]);
    return rows.map((row) => ({
      id: idFromUuid('delivery', row.id),
      eventId: idFromUuid('event', row.event_id),
      endpointId: idFromUuid('endpoint', row.endpoint_id),
      leaseToken: row.lease_token,
      previousAttempts: row.attempt_count,
    }));
  }

  /** Kết thúc `failed` vì endpoint đã xóa/tắt; giữ nguyên `attempt_count`, `last_error`. */
  async failForEndpoint(
    claim: ClaimedDelivery,
    input: FailForEndpointInput,
  ): Promise<GuardedWriteResult> {
    const { rowCount } = await this.pool.query(
      `UPDATE deliveries
       SET status = 'failed', failed_reason = $3, lease_until = NULL, lease_token = NULL,
         updated_at = $4
       WHERE id = $1 AND lease_token = $2`,
      [idToUuid(claim.id), claim.leaseToken, input.reason, input.now],
    );
    return rowCount === 1 ? 'done' : 'lease_lost';
  }

  /** Đưa vào lô; trả về sau khi lô chứa nó đã commit. */
  recordAttempt(
    claim: ClaimedDelivery,
    input: RecordAttemptInput,
    onRecorded: TransactionStep,
  ): Promise<GuardedWriteResult> {
    return this.attemptWrites.call({ claim, input, onRecorded });
  }

  /**
   * Ghi kết quả của cả lô trong một transaction (spec 07 bước 5), rồi chạy `onRecorded` của những delivery
   * còn giữ được quyền. Nhận ra "còn giữ quyền" theo MÃ giữ quyền chứ không theo ID: trong một lô có thể có
   * cả người giữ cũ và người giữ mới của cùng một delivery.
   */
  private recordAll(items: AttemptWrite[]): Promise<GuardedWriteResult[]> {
    return withTransaction(this.pool, async (client) => {
      const owned = await writeAttempts(client, items);
      const isOwned = ({ claim }: AttemptWrite) => owned.has(claim.leaseToken);
      await runSteps(
        items.filter(isOwned).map(({ onRecorded }) => onRecorded),
        toTransaction(client),
      );
      return items.map((item) => (isOwned(item) ? 'done' : 'lease_lost'));
    });
  }
}

/**
 * Câu ghi kết quả của cả lô (bảng cập nhật của spec 07):
 * - `updated`: tăng `attempt_count`, đặt `last_error`, `gate_blocked_count` về 0; `next_attempt_at` chỉ đổi
 *   khi hẹn lại (`next_at` không null). Sai mã giữ quyền thì không có dòng nào.
 * - `inserted`: thêm attempt cho đúng các dòng vừa cập nhật, số thứ tự = lớn nhất trong lịch sử + 1, kể cả qua
 *   replay (WRK-08). Không ai ghi chen được: mỗi mã giữ quyền chỉ dùng được một lần.
 */
const RECORD_ATTEMPTS_SQL = `
  WITH input AS (
    SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::timestamptz[],
      $6::text[], $7::timestamptz[], $8::uuid[], $9::timestamptz[], $10::int[], $11::int[],
      $12::text[], $13::text[])
      AS t(id, token, status, failed_reason, next_at, last_error, now, attempt_id, started_at,
        duration_ms, http_status, response_snippet, error)
  ), updated AS (
    UPDATE deliveries d
    SET status = input.status::delivery_status,
      failed_reason = input.failed_reason::delivery_failed_reason,
      next_attempt_at = COALESCE(input.next_at, d.next_attempt_at),
      attempt_count = d.attempt_count + 1, last_error = input.last_error, gate_blocked_count = 0,
      lease_until = NULL, lease_token = NULL, updated_at = input.now
    FROM input WHERE d.id = input.id AND d.lease_token = input.token
    RETURNING input.token
  ), inserted AS (
    INSERT INTO attempts (id, delivery_id, attempt_number, started_at, duration_ms,
      http_status, response_snippet, error)
    SELECT i.attempt_id, i.id,
      COALESCE((SELECT max(attempt_number) FROM attempts a WHERE a.delivery_id = i.id), 0) + 1,
      i.started_at, i.duration_ms, i.http_status, i.response_snippet, i.error::attempt_error
    FROM input i JOIN updated ON updated.token = i.token
  )
  SELECT token FROM updated`;

/** Ghi attempt và trạng thái mới của cả lô; trả về mã giữ quyền của những delivery ghi được. */
async function writeAttempts(
  client: pg.PoolClient,
  items: AttemptWrite[],
): Promise<Set<string>> {
  const claims = items.map(({ claim }) => claim);
  const inputs = items.map(({ input }) => input);
  const decisions = inputs.map(({ decision }) => decision);
  const attempts = inputs.map(({ attempt }) => attempt);
  const { rows } = await client.query<{ token: string }>(RECORD_ATTEMPTS_SQL, [
    claims.map((claim) => idToUuid(claim.id)),
    claims.map((claim) => claim.leaseToken),
    decisions.map((d) => d.status),
    decisions.map((d) => (d.status === 'failed' ? d.reason : null)),
    decisions.map((d) => (d.status === 'pending' ? d.nextAttemptAt : null)),
    inputs.map((input) => input.lastError),
    inputs.map((input) => input.now),
    attempts.map((attempt) => idToUuid(attempt.id)),
    attempts.map((attempt) => attempt.startedAt),
    attempts.map((attempt) => attempt.durationMs),
    attempts.map((attempt) => attempt.httpStatus),
    attempts.map((attempt) => attempt.responseSnippet),
    attempts.map((attempt) => attempt.error),
  ]);
  return new Set(rows.map((row) => row.token));
}
