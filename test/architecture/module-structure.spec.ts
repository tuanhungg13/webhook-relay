import { globSync, readFileSync } from 'node:fs';
import { findAmbientUses, importedNames } from './source-usage.js';

/**
 * Mọi chỗ một file trong `src` được phép nằm (ARCH-02, ARCH-06). Không khớp dòng nào thì test đỏ:
 * muốn có thư mục mới phải thêm vào đây, tức là một quyết định có chủ ý chứ không phải tiện tay.
 */
const ALLOWED_PLACES = [
  /^src\/core\/[^/]+\.ts$/,
  /^src\/platform\/(http\/)?[^/]+\.ts$/,
  /^src\/adapters\/[^/]+\/[^/]+\.ts$/,
  /^src\/apps\/([^/]+\/(http\/)?)?[^/]+\.ts$/,
  /^src\/features\/[^/]+\/(domain|use-cases|http)\/[^/]+\.ts$/,
  /^src\/features\/[^/]+\/ports\/[^/]+\.port\.ts$/,
  /^src\/features\/[^/]+\/contract\/[^/]+\.contract\.ts$/,
  /^src\/features\/[^/]+\/adapters\/[^/]+\/[^/]+\.ts$/,
];

/** Tên file hay thư mục không nói lên vai trò, dễ thành chỗ chứa đủ thứ (ARCH-02). */
const VAGUE_NAME = /\/(utils?|shared|common|helpers?|misc)(\/|\.ts$)/;

/**
 * Port trả dữ liệu mà KHÔNG kiểm dữ liệu thuộc app nào → những file được import nó (ARCH-18). Use
 * case khác phải đi qua `OwnedDeliveries`.
 */
const UNCHECKED_PORTS: Record<string, string[]> = {
  DeliveryQueryStore: [
    'src/features/delivery/adapters/postgres/delivery-query-store.ts',
    'src/features/delivery/use-cases/owned-deliveries.ts',
  ],
};

/** Đường dẫn (dấu `/`) của mọi file `.ts` trong `src`. */
const FILES = globSync('src/**/*.ts')
  .map((file) => file.replaceAll('\\', '/'))
  .sort();

/** File code của `core` và các module, bỏ test. */
const BUSINESS_FILES = FILES.filter(
  (file) => /^src\/(core|features)\//.test(file) && !file.endsWith('.spec.ts'),
);

/** File nằm sai chỗ hoặc mang tên mơ hồ. */
function isMisplaced(file: string): boolean {
  return (
    VAGUE_NAME.test(file) || !ALLOWED_PLACES.some((place) => place.test(file))
  );
}

describe('module structure', () => {
  it('every file sits in a known place (ARCH-02, ARCH-06)', () => {
    expect(FILES.filter(isMisplaced)).toEqual([]);
  });

  // Giờ lấy từ port `Clock` (DAT-22), cấu hình do `apps` đọc rồi truyền vào (DEP-10), gọi mạng là
  // việc của adapter.
  it('business code never reads the clock or environment, nor calls the network itself', () => {
    const violations = BUSINESS_FILES.flatMap((file) =>
      findAmbientUses(readFileSync(file, 'utf8'))
        .filter(({ name }) => name !== 'fetch' || !file.includes('/adapters/'))
        .map(({ name, line }) => `${file}:${line} ${name}`),
    );
    expect(violations).toEqual([]);
  });

  it.each(Object.entries(UNCHECKED_PORTS))(
    'only the ownership gate imports %s (ARCH-18)',
    (port, allowed) => {
      const users = FILES.filter((file) =>
        importedNames(readFileSync(file, 'utf8')).includes(port),
      );
      expect(users).toEqual(allowed);
    },
  );
});

// Bộ kiểm mà không bắt được gì thì mọi test ở trên xanh giả; các ca này giữ cho nó bắt thật.
describe('the checks themselves', () => {
  it.each([
    'src/shared/a.ts',
    'src/features/delivery/a.ts',
    'src/features/delivery/services/a.ts',
    'src/features/delivery/use-cases/deep/a.ts',
    'src/features/delivery/ports/a.ts',
    'src/features/delivery/adapters/a.ts',
    'src/core/utils.ts',
    'src/apps/api/helpers/a.ts',
  ])('rejects %s', (file) => {
    expect(isMisplaced(file)).toBe(true);
  });

  it('finds ambient uses with their line, ignoring comments, strings and conversions', () => {
    const source = `
      // new Date() and process.env in a comment
      const text = 'Date.now()';
      const converted = new Date(ms);
      const now = new Date();
      const ms2 = Date.now();
      const url = process.env.DATABASE_URL;
      await fetch(url);
      await client.fetch(url);
      const { env } = process;
      const deps = { fetch };
      const send = fetch;
      class Loop { process() {} }
    `;
    expect(findAmbientUses(source)).toEqual([
      { name: 'new Date()', line: 5 },
      { name: 'Date.now', line: 6 },
      { name: 'process', line: 7 },
      { name: 'fetch', line: 8 },
      { name: 'process', line: 10 },
      { name: 'fetch', line: 11 },
      { name: 'fetch', line: 12 },
    ]);
  });

  it('reads the original name of renamed and type-only imports', () => {
    expect(
      importedNames(
        "import type { A as B, C } from './x.js';\nimport { type D } from './y.js';",
      ),
    ).toEqual(['A', 'C', 'D']);
  });
});
