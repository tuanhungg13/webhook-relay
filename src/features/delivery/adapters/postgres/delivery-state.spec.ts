import { readFileSync } from 'node:fs';
import {
  ATTEMPT_ERRORS,
  DELIVERY_FAILED_REASONS,
  DELIVERY_STATUSES,
} from '../../domain/delivery-state.js';

/** Ảnh chụp schema hiện tại (`pnpm db:schema` sinh lại sau mỗi migration). */
const SCHEMA_SQL = readFileSync(
  new URL('../../../../adapters/postgres/schema.sql', import.meta.url),
  'utf8',
);

/**
 * Đọc danh sách giá trị của kiểu enum `name` trong `schema.sql`, theo đúng thứ tự khai báo.
 * Regex lấy phần trong ngoặc của `CREATE TYPE public.<name> AS ENUM (...)`.
 */
function schemaEnum(name: string): string[] {
  const match = new RegExp(
    `CREATE TYPE public\\.${name} AS ENUM \\(([^)]*)\\)`,
  ).exec(SCHEMA_SQL);
  if (!match) throw new Error(`enum ${name} not found in schema.sql`);
  return [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

// U1: thêm giá trị enum ở database mà quên ở code (hoặc ngược lại) thì test đỏ. Danh sách
// trạng thái còn quyết định các nhánh `UNION ALL` của danh sách delivery (lát 7, quyết định #1).
describe('delivery-state matches the database enums', () => {
  it.each([
    ['delivery_status', DELIVERY_STATUSES],
    ['delivery_failed_reason', DELIVERY_FAILED_REASONS],
    ['attempt_error', ATTEMPT_ERRORS],
  ])('%s', (name, values) => {
    expect(schemaEnum(name)).toEqual([...values]);
  });
});
