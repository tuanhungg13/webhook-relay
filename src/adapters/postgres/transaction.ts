import type pg from 'pg';
import type { Transaction } from '../../platform/transaction.js';

/**
 * Chạy `work` trong một transaction trên một kết nối riêng: `BEGIN`, rồi `COMMIT` nếu `work`
 * xong, `ROLLBACK` nếu ném lỗi (lỗi gốc được ném tiếp, vì đó là thứ có ích để tìm nguyên nhân).
 *
 * Kết nối luôn được trả về pool. `ROLLBACK` cũng lỗi (vd mất kết nối) nghĩa là kết nối đang
 * hỏng: đánh dấu để pool hủy nó thay vì đưa một kết nối kẹt giữa transaction cho request khác.
 * Mức cô lập là READ COMMITTED mặc định của Postgres (ING-03.7).
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: unknown) => {
      brokenConnection =
        rollbackError instanceof Error
          ? rollbackError
          : new Error('ROLLBACK failed');
    });
    throw error;
  } finally {
    client.release(brokenConnection);
  }
}

/** Gói kết nối đang mở transaction thành `Transaction` mờ, để đưa cho module khác. */
export function toTransaction(client: pg.PoolClient): Transaction {
  return client as unknown as Transaction;
}

/**
 * Lấy lại kết nối thật từ `Transaction`. Ép kiểu an toàn vì `toTransaction` ở trên là chỗ duy
 * nhất tạo ra `Transaction` khi chạy thật.
 */
export function clientOf(tx: Transaction): pg.PoolClient {
  return tx as unknown as pg.PoolClient;
}
