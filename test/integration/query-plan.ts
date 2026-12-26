import type pg from 'pg';

/** Một câu SQL mà adapter định chạy, kèm tham số. */
interface CapturedQuery {
  text: string;
  values: unknown[];
}

/** Một nút trong kế hoạch chạy mà `EXPLAIN (FORMAT JSON)` trả về; chỉ khai phần test cần. */
interface PlanNode {
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/**
 * Bắt câu SQL đầu tiên mà `run` gửi đi, không chạy nó. Nhờ vậy test hỏi được kế hoạch của ĐÚNG câu
 * trong adapter, thay vì của một bản chép tay sẽ lệch dần.
 */
export async function captureQuery(
  run: (client: pg.PoolClient) => Promise<unknown>,
): Promise<CapturedQuery> {
  const captured: CapturedQuery[] = [];
  const recorder = {
    query: (text: string, values: unknown[] = []) => {
      captured.push({ text, values });
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  };
  await run(recorder as unknown as pg.PoolClient);
  const [first] = captured;
  if (!first) throw new Error('no query was sent');
  return first;
}

/** Tên các chỉ mục mà Postgres sẽ dùng để TÌM dòng cho `query`, theo thống kê hiện tại. */
export async function plannedIndexes(
  pool: pg.Pool,
  query: CapturedQuery,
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
