import ts from 'typescript';

/** Một chỗ code lấy thẳng thứ của môi trường chạy thay vì nhận qua port hay cấu hình. */
export interface AmbientUse {
  name: 'new Date()' | 'Date.now' | 'process' | 'fetch';
  /** Số dòng trong file, đếm từ 1. */
  line: number;
}

/** Dựng cây cú pháp (AST) của một file TypeScript. */
function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
}

/** `node` có phải đúng tên `name` không (vd `Date`, `process`). */
function isNamed(node: ts.Node, name: string): boolean {
  return ts.isIdentifier(node) && node.text === name;
}

/**
 * `node` có phải chỗ DÙNG biến toàn cục `name` không. Tên sau dấu chấm (`client.fetch`) và tên đang
 * được khai báo (`fetch() {}`, `{ process: 1 }`) không tính; `{ fetch }` viết tắt thì có.
 */
function isGlobalReference(node: ts.Node, name: string): boolean {
  if (!isNamed(node, name)) return false;
  const { parent } = node;
  const isOwnName = 'name' in parent && parent.name === node;
  return !isOwnName || ts.isShorthandPropertyAssignment(parent);
}

/** Tên thứ môi trường mà `node` dùng trực tiếp, không phải thì null. */
function ambientName(node: ts.Node): AmbientUse['name'] | null {
  // `new Date(x)` chỉ đổi kiểu nên được phép; không có tham số mới là "đọc giờ máy".
  if (ts.isNewExpression(node) && isNamed(node.expression, 'Date')) {
    return (node.arguments?.length ?? 0) === 0 ? 'new Date()' : null;
  }
  if (isGlobalReference(node, 'fetch')) return 'fetch';
  if (isGlobalReference(node, 'process')) return 'process';
  return ts.isPropertyAccessExpression(node) &&
    isNamed(node.expression, 'Date') &&
    node.name.text === 'now'
    ? 'Date.now'
    : null;
}

/**
 * Tìm mọi chỗ file đọc giờ máy, biến môi trường hoặc gọi mạng trực tiếp. Đọc bằng AST nên comment
 * và chuỗi nhắc tới các tên này không bị tính nhầm.
 */
export function findAmbientUses(source: string): AmbientUse[] {
  const file = parse(source);
  const uses: AmbientUse[] = [];
  /** Duyệt cây theo chiều sâu. */
  const visit = (node: ts.Node): void => {
    const name = ambientName(node);
    if (name) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      uses.push({ name, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return uses;
}

/** Tên gốc (trước `as`) của mọi thứ file import dạng `{ ... }`. */
export function importedNames(source: string): string[] {
  return parse(source).statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement)) return [];
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return [];
    return bindings.elements.map((e) => (e.propertyName ?? e.name).text);
  });
}
