import { z } from 'zod';
import {
  commonSchema,
  databaseFields,
  duration,
  fromText,
  insecureHttpFields,
  loadConfig,
  parseDurationMs,
  positiveInt,
  refineInsecureHttp,
} from '../../platform/config.js';

/**
 * Đổi danh sách thời lượng cách nhau bởi dấu phẩy (`"5s, 5m, 2h"`) ra mảng mili giây; phần tử
 * rỗng bị bỏ qua. Phần tử sai thì ném lỗi của `parseDurationMs`, có nêu đúng phần tử đó.
 */
function parseDurationList(value: string): number[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map(parseDurationMs);
}

/** Kiểu zod cho biến môi trường dạng danh sách thời lượng. */
const durationList = fromText(parseDurationList);

/** Số kết nối Postgres mặc định của tiến trình `worker` (spec 13). */
const WORKER_DEFAULT_POOL_SIZE = 20;
/** Mặc định của `WORKER_CONCURRENCY`: số delivery gửi song song tối đa của một worker. */
const DEFAULT_WORKER_CONCURRENCY = 200;
/** Mặc định của `MAX_ATTEMPTS` (spec 08). */
const DEFAULT_MAX_ATTEMPTS = 8;
/** Lịch retry mặc định của spec 08: delay sau attempt lỗi thứ 1, 2, ... */
const DEFAULT_RETRY_DELAYS = '5s,5m,30m,2h,5h,10h,10h';
/** Lease phải dài hơn `REQUEST_TIMEOUT` ít nhất chừng này (WRK-03). */
const LEASE_MARGIN_MS = 15_000;

/**
 * Cấu hình của tiến trình `worker`: gửi song song, ngủ khi hết việc (chỉ giai đoạn 1), timeout
 * HTTP, lease, lịch retry, Postgres; kèm SEC-05 và các ràng buộc khởi động của spec 13.
 *
 * Các luật chéo chạy cả khi biến khác đã sai (`when: () => true`, DEP-10), nên giá trị có thể là
 * giá trị hỏng (`undefined`): so sánh với `undefined` luôn ra `false` nên luật viết dạng
 * `!(sai)` để im lặng, còn lỗi gốc của biến đó đã được báo riêng.
 */
const workerSchema = refineInsecureHttp(
  commonSchema.extend({
    ...insecureHttpFields,
    WORKER_CONCURRENCY: positiveInt(DEFAULT_WORKER_CONCURRENCY),
    WORKER_IDLE_SLEEP: duration.default(parseDurationMs('200ms')),
    REQUEST_TIMEOUT: duration.default(parseDurationMs('10s')),
    CONNECT_TIMEOUT: duration.default(parseDurationMs('3s')),
    LEASE_DURATION: duration.default(parseDurationMs('30s')),
    MAX_ATTEMPTS: positiveInt(DEFAULT_MAX_ATTEMPTS),
    RETRY_DELAYS: durationList.default(parseDurationList(DEFAULT_RETRY_DELAYS)),
    ...databaseFields(WORKER_DEFAULT_POOL_SIZE),
  }),
)
  .refine(
    (config) =>
      // RETRY_DELAYS sai thì không phải mảng; lỗi đó đã được báo riêng.
      !Array.isArray(config.RETRY_DELAYS) ||
      config.MAX_ATTEMPTS === config.RETRY_DELAYS.length + 1,
    {
      path: ['MAX_ATTEMPTS'],
      message: 'must equal the number of RETRY_DELAYS + 1',
      when: () => true,
    },
  )
  .refine(
    (config) =>
      !(config.LEASE_DURATION < config.REQUEST_TIMEOUT + LEASE_MARGIN_MS),
    {
      path: ['LEASE_DURATION'],
      message: 'must be at least REQUEST_TIMEOUT + 15s (WRK-03)',
      when: () => true,
    },
  )
  .refine((config) => !(config.CONNECT_TIMEOUT >= config.REQUEST_TIMEOUT), {
    path: ['CONNECT_TIMEOUT'],
    message: 'must be less than REQUEST_TIMEOUT',
    when: () => true,
  });

/** Cấu hình của tiến trình `worker` sau khi đọc: thời lượng đã đổi ra mili giây. */
export type WorkerConfig = z.infer<typeof workerSchema>;

/** Đọc và kiểm tra cấu hình của tiến trình `worker`. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  return loadConfig(workerSchema, env);
}
