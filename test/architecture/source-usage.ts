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

/** Một chỗ trong file, kèm thứ tìm thấy ở đó. */
export interface SourceMatch {
  text: string;
  /** Số dòng trong file, đếm từ 1. */
  line: number;
}

/** Duyệt cả file theo chiều sâu, gom những node mà `pick` trả về chữ (null là bỏ qua). */
function collect(
  source: string,
  pick: (node: ts.Node) => string | null,
): SourceMatch[] {
  const file = parse(source);
  const found: SourceMatch[] = [];
  /** Kiểm một node rồi đi tiếp xuống các node con. */
  const visit = (node: ts.Node): void => {
    const text = pick(node);
    if (text !== null) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      found.push({ text, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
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

/** Mọi chuỗi trong file bắt đầu bằng `prefix`, kể cả phần đầu của template string. */
export function stringsStartingWith(
  source: string,
  prefix: string,
): SourceMatch[] {
  return collect(source, (node) => {
    const isText = ts.isStringLiteralLike(node) || ts.isTemplateHead(node);
    return isText && node.text.startsWith(prefix) ? node.text : null;
  });
}

/** Kiểu của kết nối Redis và hàm tạo ra nó (`src/adapters/redis/client.ts`). */
const REDIS_TYPE = 'Redis';
const REDIS_FACTORY = 'createRedis';

/** Khai báo `node` có phải của một kết nối Redis không: ghi kiểu `Redis` hoặc gán từ `createRedis`. */
function declaresRedis(node: ts.Node): boolean {
  if (
    !ts.isVariableDeclaration(node) &&
    !ts.isParameter(node) &&
    !ts.isPropertySignature(node) &&
    !ts.isPropertyDeclaration(node)
  ) {
    return false;
  }
  const { type } = node;
  if (type && ts.isTypeReferenceNode(type)) {
    return isNamed(type.typeName, REDIS_TYPE);
  }
  return (
    ts.isVariableDeclaration(node) &&
    node.initializer !== undefined &&
    ts.isCallExpression(node.initializer) &&
    isNamed(node.initializer.expression, REDIS_FACTORY)
  );
}

/**
 * Mọi thành viên của kết nối Redis mà file dùng tới, dạng `tên.thành_viên` (vd `redis.xAdd`). Nhận ra kết
 * nối theo TÊN đã khai trong chính file đó, nên biến được phá cấu trúc (`const { redis } = deps`) vẫn bị thấy.
 */
export function redisMembersUsed(source: string): SourceMatch[] {
  const names = new Set(
    collect(source, (node) =>
      declaresRedis(node)
        ? (node as ts.NamedDeclaration).name!.getText()
        : null,
    ).map(({ text }) => text),
  );
  return collect(source, (node) => {
    if (!ts.isPropertyAccessExpression(node)) return null;
    const { expression } = node;
    const owner = ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : expression.getText();
    return names.has(owner) ? `${owner}.${node.name.text}` : null;
  });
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
