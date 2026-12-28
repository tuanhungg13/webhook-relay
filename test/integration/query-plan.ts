import type pg from 'pg';

/** Một câu SQL mà adapter gửi đi, kèm tham số. */
export interface SentQuery {
  text: string;
  values: unknown[];
}

/** Một nút trong kế hoạch chạy mà `EXPLAIN (FORMAT JSON)` trả về; chỉ khai phần test cần. */
interface PlanNode {
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/**
 * Bắt mọi câu SQL mà `run` gửi đi, không chạy câu nào (câu nào cũng trả rỗng). Nhờ vậy test hỏi được kế hoạch
 * của ĐÚNG câu trong adapter, thay vì của một bản chép tay sẽ lệch dần.
 *
 * Thứ đưa cho `run` đóng được cả hai vai: pool (có `connect`) và một kết nối đang mở (có `release`).
 */
export async function captureQueries(
  run: (recorder: pg.Pool & pg.PoolClient) => Promise<unknown>,
): Promise<SentQuery[]> {
  const sent: SentQuery[] = [];
  const recorder = {
    query: (text: string, values: unknown[] = []) => {
      sent.push({ text, values });
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    connect: () => Promise.resolve(recorder),
    release: () => undefined,
    on: () => recorder,
    off: () => recorder,
  };
  await run(recorder as unknown as pg.Pool & pg.PoolClient);
  return sent;
}

/** Tên các chỉ mục mà Postgres sẽ dùng để TÌM dòng cho `query`, theo thống kê hiện tại. */
export async function plannedIndexes(
  pool: pg.Pool,
  query: SentQuery,
): Promise<string[]> {
  const { rows } = await pool.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
    `EXPLAIN (FORMAT JSON) ${query.text}`,
    query.values,
  );
  /** Gom tên chỉ mục của một nút và mọi nút con. */
  const indexesOf = (node: PlanNode): string[] => [
    ...(node['Index Name'] ? [node['Index Name']] : []),
    ...(node.Plans ?? []).flatMap(indexesOf),
  ];
  return rows[0]!['QUERY PLAN'].flatMap(({ Plan }) => indexesOf(Plan));
}
