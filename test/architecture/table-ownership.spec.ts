import { globSync, readFileSync } from 'node:fs';
import { findTableUsages, nonTypeStatements } from './sql-table-usage.js';

/**
 * Bảng → module sở hữu (ARCH-16). Chỉ `features/<module>/adapters/postgres/` được viết SQL lên bảng
 * của module đó, kể cả `SELECT` và `JOIN`. Thêm bảng mới thì phải khai chủ ở đây, không thì test đỏ.
 */
const TABLE_OWNERS: Record<string, string> = {
  apps: 'access',
  api_keys: 'access',
  endpoints: 'endpoints',
  events: 'ingestion',
  idempotency_keys: 'ingestion',
  outbox: 'ingestion',
  deliveries: 'delivery',
  attempts: 'delivery',
};

/** Tên mọi bảng đã khai chủ. */
const TABLES = Object.keys(TABLE_OWNERS);

/** Ảnh chụp schema hiện tại: nguồn cho biết database thật sự có bảng, khóa ngoại nào. */
const SCHEMA_SQL = readFileSync('src/adapters/postgres/schema.sql', 'utf8');

/** Đường dẫn (dấu `/`) của các file `.ts` khớp `pattern`, bỏ file test. */
function sourceFiles(pattern: string): string[] {
  return globSync(pattern)
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !file.endsWith('.spec.ts'))
    .sort();
}

/** Mọi adapter Postgres: của từng module và phần dùng chung ở `src/adapters/postgres/`. */
const POSTGRES_ADAPTERS = [
  ...sourceFiles('src/features/*/adapters/postgres/**/*.ts'),
  ...sourceFiles('src/adapters/postgres/**/*.ts'),
];

/** Module của một file adapter Postgres; file dùng chung (`pool.ts`...) thì không thuộc ai. */
function postgresModule(file: string): string | null {
  return /^src\/features\/([^/]+)\//.exec(file)?.[1] ?? null;
}

describe('table ownership (ARCH-16)', () => {
  it('every table of the schema has exactly one owner', () => {
    const tables = [...SCHEMA_SQL.matchAll(/^CREATE TABLE public\.(\w+)/gm)];
    expect(tables.map((match) => match[1]).sort()).toEqual([...TABLES].sort());
  });

  it('a Postgres adapter only touches tables of its own module', () => {
    const usages = POSTGRES_ADAPTERS.flatMap((file) =>
      findTableUsages(readFileSync(file, 'utf8'), TABLES, 'any').map(
        (usage) => ({ ...usage, file }),
      ),
    );
    const violations = usages
      .filter(
        ({ table, file }) =>
          table === null || TABLE_OWNERS[table] !== postgresModule(file),
      )
      .map(
        ({ table, line, file }) => `${file}:${line} ${table ?? '<dynamic>'}`,
      );
    expect(violations).toEqual([]);
    // Mỗi module có bảng đều phải bị soi; thiếu tức là đường dẫn ở trên đã lệch và test xanh giả.
    expect(new Set(usages.map(({ file }) => postgresModule(file)))).toEqual(
      new Set(Object.values(TABLE_OWNERS)),
    );
  });

  it('no SQL on tables outside the Postgres adapters', () => {
    const violations = sourceFiles('src/**/*.ts')
      .filter((file) => !POSTGRES_ADAPTERS.includes(file))
      .flatMap((file) =>
        findTableUsages(readFileSync(file, 'utf8'), TABLES, 'sql').map(
          ({ table, line }) => `${file}:${line} ${table ?? '<dynamic>'}`,
        ),
      );
    expect(violations).toEqual([]);
  });

  // Khóa ngoại giữa hai module được giữ để bảo vệ toàn vẹn dữ liệu, nhưng CASCADE / SET NULL
  // nghĩa là xóa dòng của module này sẽ tự xóa hoặc sửa dòng của module kia.
  it('foreign keys between modules never cascade', () => {
    const keys = [
      ...SCHEMA_SQL.matchAll(
        /ALTER TABLE ONLY public\.(\w+)\s+ADD CONSTRAINT \w+ FOREIGN KEY \([^)]*\) REFERENCES public\.(\w+)\([^)]*\)([^;]*);/g,
      ),
    ];
    expect(keys.length).toBeGreaterThan(0);
    const violations = keys
      .filter(([, from, to]) => TABLE_OWNERS[from!] !== TABLE_OWNERS[to!])
      .filter(([, , , actions]) => /ON (DELETE|UPDATE)/.test(actions!))
      .map(([, from, to]) => `${from} -> ${to}`);
    expect(violations).toEqual([]);
  });

  // View, function, trigger chạy trong database nên chạm được bảng của module khác mà test đọc
  // code TypeScript ở trên không thấy.
  it('the schema has no views, functions or triggers', () => {
    expect(SCHEMA_SQL).not.toMatch(
      /^CREATE (OR REPLACE )?(MATERIALIZED VIEW|VIEW|FUNCTION|PROCEDURE|TRIGGER|RULE)\b/m,
    );
  });
});

describe('module contracts (ARCH-12)', () => {
  const contracts = sourceFiles('src/features/*/contract/**/*.ts');

  it('contract files are named *.contract.ts and hold types only', () => {
    expect(contracts.length).toBeGreaterThan(0);
    for (const file of contracts) {
      expect(file).toMatch(/\.contract\.ts$/);
      expect(nonTypeStatements(readFileSync(file, 'utf8')), file).toEqual([]);
    }
  });
});

// Bộ kiểm mà không bắt được gì thì mọi test ở trên xanh giả; các ca này giữ cho nó bắt thật.
describe('findTableUsages', () => {
  /** Tên bảng tìm thấy trong `source`; tên động là `null`. */
  const tablesIn = (source: string, mention: 'any' | 'sql' = 'any') =>
    findTableUsages(source, TABLES, mention).map((usage) => usage.table);

  it.each([
    ['SELECT', "q('SELECT 1 FROM events')", ['events']],
    [
      'comma join',
      "q('SELECT 1 FROM events e, endpoints p')",
      ['events', 'endpoints'],
    ],
    ['template', 'q(`UPDATE endpoints SET x = ${v}`)', ['endpoints']],
    ['schema prefix', 'q(\'DELETE FROM public."events"\')', ['events']],
    ['name kept apart', "checks.push(['endpoints', id])", ['endpoints']],
    ['dynamic name', 'q(`SELECT 1 FROM ${table} WHERE id = $1`)', [null]],
  ])('finds a table in %s', (_, source, expected) => {
    expect(tablesIn(source)).toEqual(expected);
  });

  it('ignores comments, import paths, longer names and subqueries', () => {
    const source = `
      import type { A } from '../endpoints/endpoints.js';
      // SELECT 1 FROM events
      q('SELECT event_types, endpoint_id FROM (SELECT 1) AS d');
      q(\`SELECT * FROM (\${branches}) AS d\`);
    `;
    expect(tablesIn(source)).toEqual([]);
  });

  it('in sql mode only counts names after an SQL keyword', () => {
    expect(tablesIn("log('claiming deliveries failed')", 'sql')).toEqual([]);
    expect(tablesIn("q('select 1 from deliveries')", 'sql')).toEqual([
      'deliveries',
    ]);
  });

  it('reports the line of the table inside a multi-line string', () => {
    const source = 'a;\nq(`SELECT 1\n  FROM events`);';
    expect(findTableUsages(source, TABLES, 'any')).toEqual([
      { table: 'events', line: 3 },
    ]);
  });
});

describe('nonTypeStatements', () => {
  it('accepts types and rejects running code and value imports', () => {
    expect(
      nonTypeStatements(
        "import type { A } from './a.js';\nexport interface B { a: A }\nexport type C = B;",
      ),
    ).toEqual([]);
    expect(
      nonTypeStatements(
        "import { a } from './a.js';\nexport const b = 1;\nexport function c() {}",
      ),
    ).toHaveLength(3);
  });
});
