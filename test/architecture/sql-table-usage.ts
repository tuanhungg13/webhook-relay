import ts from 'typescript';

/** Một lần chuỗi trong code nhắc tới bảng database. */
export interface TableUsage {
  /** Tên bảng; `null` khi tên bảng được ghép động (`FROM ${table}`) nên không biết là bảng nào. */
  table: string | null;
  /** Số dòng trong file, đếm từ 1. */
  line: number;
}

/** Từ khóa SQL đứng ngay trước tên bảng. */
const TABLE_KEYWORDS = 'FROM|JOIN|INTO|UPDATE|TABLE|TRUNCATE|USING';
/** Ký tự thay cho chỗ `${...}` trong template string, để nhận ra tên bảng ghép động. */
const HOLE = '\u0000';
/** Tên bảng ghép động: từ khóa rồi tới ngay `${...}`, có thể có `ONLY`, `public.` hay dấu nháy kép. */
const DYNAMIC_TABLE = new RegExp(
  `\\b(?:${TABLE_KEYWORDS})\\s+(?:ONLY\\s+)?(?:public\\.)?"?${HOLE}`,
  'gi',
);

/**
 * Tìm mọi chỗ một file TypeScript nhắc tới các bảng `tables` trong chuỗi, và mọi tên bảng động.
 *
 * Đọc bằng AST (cây cú pháp do trình biên dịch TypeScript dựng) thay vì tìm chữ trong file, nên
 * comment và đường dẫn `import` không bị tính nhầm.
 *
 * - `mention: 'any'`: tính cả chuỗi chỉ có tên bảng, vd `['endpoints', id]`. Dùng cho adapter
 *   Postgres, nơi tên bảng có thể được cất riêng rồi mới ghép vào câu SQL.
 * - `mention: 'sql'`: chỉ tính khi tên bảng đứng sau từ khóa SQL. Dùng cho phần code còn lại, nơi
 *   chữ "endpoints" thường chỉ là lời văn trong thông báo.
 */
export function findTableUsages(
  source: string,
  tables: readonly string[],
  mention: 'any' | 'sql',
): TableUsage[] {
  const names = tables.join('|');
  const pattern =
    mention === 'any'
      ? new RegExp(`\\b(${names})\\b`, 'g')
      : new RegExp(
          `\\b(?:${TABLE_KEYWORDS})\\s+(?:ONLY\\s+)?(?:public\\.)?"?(${names})\\b`,
          'gi',
        );
  const file = ts.createSourceFile(
    'source.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const usages: TableUsage[] = [];

  /** Duyệt cây theo chiều sâu, kiểm từng chuỗi gặp được. */
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    const text = stringText(node);
    if (text !== null) {
      const lineAt = (index: number) =>
        file.getLineAndCharacterOfPosition(node.getStart()).line +
        text.slice(0, index).split('\n').length;
      for (const match of text.matchAll(pattern)) {
        usages.push({ table: match[1]!, line: lineAt(match.index) });
      }
      for (const match of text.matchAll(DYNAMIC_TABLE)) {
        usages.push({ table: null, line: lineAt(match.index) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return usages;
}

/** Nội dung của node nếu nó là chuỗi hay template string (chỗ `${...}` thành `HOLE`), không thì null. */
function stringText(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  return (
    node.head.text +
    node.templateSpans.map((span) => HOLE + span.literal.text).join('')
  );
}

/**
 * Các câu lệnh ở mức ngoài cùng của file KHÔNG phải khai báo kiểu (`import type`, `interface`,
 * `type`). File contract phải trả mảng rỗng: contract chỉ mô tả, không chứa mã chạy.
 */
export function nonTypeStatements(source: string): string[] {
  const file = ts.createSourceFile(
    'source.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  return file.statements
    .filter(
      (statement) =>
        !ts.isInterfaceDeclaration(statement) &&
        !ts.isTypeAliasDeclaration(statement) &&
        !(
          ts.isImportDeclaration(statement) &&
          statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        ),
    )
    .map((statement) => statement.getText().split('\n')[0]!);
}
