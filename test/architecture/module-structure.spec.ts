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

/** Thư mục module delivery, nơi có hầu hết các file được phép bên dưới. */
const DELIVERY = 'src/features/delivery';

/**
 * Port và contract đọc/ghi theo ID mà KHÔNG kiểm ID thuộc app nào → những file được import nó
 * (ARCH-18). Dùng thẳng với ID do App gửi lên là lộ hoặc sửa dữ liệu của app khác, nên thêm file vào
 * đây phải là một quyết định: hoặc file đó không nhận ID từ App (worker), hoặc nó đã kiểm quyền trước.
 */
const UNCHECKED_PORTS: Record<string, string[]> = {
  // Đọc delivery cho App: chỉ qua cửa kiểm quyền `OwnedDeliveries`.
  DeliveryQueryStore: [
    `${DELIVERY}/adapters/postgres/delivery-query-store.ts`,
    `${DELIVERY}/use-cases/owned-deliveries.ts`,
  ],
  // Chỉ worker: delivery lấy từ lượt giành quyền, không từ App.
  DeliveryStore: [
    'src/apps/worker/delivery-loop.ts',
    `${DELIVERY}/adapters/postgres/delivery-store.ts`,
    `${DELIVERY}/use-cases/deliver.use-case.ts`,
  ],
  // Chỉ dispatcher: ID sự kiện lấy từ hàng đợi, không từ App.
  EventRouteReader: [
    `${DELIVERY}/use-cases/fan-out-event.use-case.ts`,
    'src/features/ingestion/adapters/postgres/event-contracts.ts',
  ],
  EventDispatchMarker: [
    `${DELIVERY}/use-cases/fan-out-event.use-case.ts`,
    'src/features/ingestion/adapters/postgres/event-contracts.ts',
  ],
  // Endpoint do `findSubscribed` trả về, đã lọc đúng app và customer.
  PendingDeliveryStore: [
    `${DELIVERY}/adapters/postgres/pending-delivery-store.ts`,
    `${DELIVERY}/use-cases/fan-out-event.use-case.ts`,
  ],
  // Trả secret của endpoint: chỉ worker (SEC-13).
  EndpointTargetReader: [
    `${DELIVERY}/use-cases/deliver.use-case.ts`,
    'src/features/endpoints/adapters/postgres/endpoint-contracts.ts',
  ],
  // Chỉ worker: ghi mốc lỗi của endpoint vừa gửi.
  EndpointHealth: [
    `${DELIVERY}/use-cases/deliver.use-case.ts`,
    'src/features/endpoints/adapters/postgres/endpoint-contracts.ts',
  ],
  // Trả payload của sự kiện: chỉ worker.
  EventContentReader: [
    `${DELIVERY}/use-cases/deliver.use-case.ts`,
    'src/features/ingestion/adapters/postgres/event-contracts.ts',
  ],
  // `GetEvent` đã tìm sự kiện theo đúng app rồi mới hỏi.
  EventDeliveryReader: [
    `${DELIVERY}/adapters/postgres/delivery-query-store.ts`,
    'src/features/ingestion/use-cases/get-event.use-case.ts',
  ],
};

/** Đường dẫn (dấu `/`) của mọi file `.ts` trong `src`. */
const FILES = globSync('src/**/*.ts')
  .map((file) => file.replaceAll('\\', '/'))
  .sort();

/** Mọi file chạy thật, bỏ test. */
const SOURCE_FILES = FILES.filter((file) => !file.endsWith('.spec.ts'));

/** File code của `core` và các module. */
const BUSINESS_FILES = SOURCE_FILES.filter((file) =>
  /^src\/(core|features)\//.test(file),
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
    'only the listed files import %s, which does not check the app (ARCH-18)',
    (port, allowed) => {
      const users = SOURCE_FILES.filter((file) =>
        importedNames(readFileSync(file, 'utf8')).includes(port),
      );
      expect(users).toEqual(allowed);
    },
  );
});

describe('durability (D-34)', () => {
  // Thêm tiến trình vào đây là chấp nhận mất nửa giây kết quả cuối khi Postgres sập. `api` không bao giờ được
  // có mặt: nó đã trả `202` cho App.
  it('only processes whose work is redone may commit without waiting for the disk', () => {
    const relaxed = SOURCE_FILES.filter((file) =>
      /waitForDisk:\s*false/.test(readFileSync(file, 'utf8')),
    );
    expect(relaxed).toEqual([
      'src/apps/dispatcher/main.ts',
      'src/apps/worker/main.ts',
    ]);
  });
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
