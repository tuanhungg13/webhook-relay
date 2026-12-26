import { z } from 'zod';
import {
  commonSchema,
  databaseFields,
  duration,
  loadConfig,
  parseDurationMs,
  positiveInt,
  queueWriterFields,
} from '../../platform/config.js';

/** Số kết nối Postgres mặc định của tiến trình `relay` (spec 13). */
const RELAY_DEFAULT_POOL_SIZE = 2;
/** Mặc định của `RELAY_BATCH_SIZE`: số sự kiện chuyển mỗi lượt. */
const DEFAULT_RELAY_BATCH_SIZE = 500;

/** Cấu hình của tiến trình `relay`, kèm ràng buộc khởi động của spec 13. */
const relaySchema = commonSchema
  .extend({
    ...databaseFields(RELAY_DEFAULT_POOL_SIZE),
    ...queueWriterFields,
    RELAY_BATCH_SIZE: positiveInt(DEFAULT_RELAY_BATCH_SIZE),
    RELAY_IDLE_SLEEP: duration.default(parseDurationMs('100ms')),
    RELAY_PUBLISH_TIMEOUT: duration.default(parseDurationMs('2s')),
  })
  .refine(
    // Redis treo thì relay phải tự hủy transaction TRƯỚC khi Postgres cắt kết nối (REL-05).
    (config) => !(config.RELAY_PUBLISH_TIMEOUT >= config.DB_IDLE_TX_TIMEOUT),
    {
      path: ['RELAY_PUBLISH_TIMEOUT'],
      message: 'must be less than DB_IDLE_TX_TIMEOUT (REL-05)',
      // Chạy cả khi biến khác đã sai, để báo mọi lỗi một lần (DEP-10).
      when: () => true,
    },
  );

/** Cấu hình của tiến trình `relay` sau khi đọc: thời lượng đã đổi ra mili giây. */
export type RelayConfig = z.infer<typeof relaySchema>;

/** Đọc và kiểm tra cấu hình của tiến trình `relay`. */
export function loadRelayConfig(env: NodeJS.ProcessEnv): RelayConfig {
  return loadConfig(relaySchema, env);
}
