import { z } from 'zod';
import {
  commonSchema,
  databaseFields,
  duration,
  loadConfig,
  parseDurationMs,
  positiveInt,
  redisFields,
} from '../../platform/config.js';

/** Số kết nối Postgres mặc định của tiến trình `dispatcher` (spec 13). */
const DISPATCHER_DEFAULT_POOL_SIZE = 5;
/** Mặc định của `DISPATCHER_CONCURRENCY`: số sự kiện fan-out song song. */
const DEFAULT_DISPATCHER_CONCURRENCY = 500;
/** Mặc định của `MAX_DELIVERY_COUNT`: tin giao quá chừng này lần thì rút khỏi hàng đợi (WRK-11). */
const DEFAULT_MAX_DELIVERY_COUNT = 5;

/**
 * Cấu hình của tiến trình `dispatcher`. Số sự kiện xử lý song song lớn hơn `DB_POOL_SIZE` nhiều: các sự kiện
 * cùng lúc được gom vào chung câu SQL (D-32), nên song song càng nhiều thì lô càng lớn chứ không cần thêm kết nối.
 */
const dispatcherSchema = commonSchema.extend({
  ...databaseFields(DISPATCHER_DEFAULT_POOL_SIZE),
  ...redisFields,
  DISPATCHER_CONCURRENCY: positiveInt(DEFAULT_DISPATCHER_CONCURRENCY),
  XAUTOCLAIM_INTERVAL: duration.default(parseDurationMs('30s')),
  CLAIM_MIN_IDLE: duration.default(parseDurationMs('60s')),
  MAX_DELIVERY_COUNT: positiveInt(DEFAULT_MAX_DELIVERY_COUNT),
});

/** Cấu hình của tiến trình `dispatcher` sau khi đọc: thời lượng đã đổi ra mili giây. */
export type DispatcherConfig = z.infer<typeof dispatcherSchema>;

/** Đọc và kiểm tra cấu hình của tiến trình `dispatcher`. */
export function loadDispatcherConfig(env: NodeJS.ProcessEnv): DispatcherConfig {
  return loadConfig(dispatcherSchema, env);
}
