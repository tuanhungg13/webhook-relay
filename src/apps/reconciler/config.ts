import { z } from 'zod';
import {
  commonSchema,
  databaseFields,
  duration,
  loadConfig,
  parseDurationMs,
  queueWriterFields,
} from '../../platform/config.js';

/** Số kết nối Postgres mặc định của tiến trình `reconciler` (spec 13). */
const RECONCILER_DEFAULT_POOL_SIZE = 2;

/** Cấu hình của tiến trình `reconciler`. */
const reconcilerSchema = commonSchema.extend({
  ...databaseFields(RECONCILER_DEFAULT_POOL_SIZE),
  ...queueWriterFields,
  RECONCILE_INTERVAL: duration.default(parseDurationMs('30s')),
  /** Đặt thấp quá thì lúc hàng đợi đang dồn ứ, reconciler lại đẩy thêm tin trùng vào (RCN-01). */
  RECONCILE_STALE_AFTER: duration.default(parseDurationMs('10m')),
});

/** Cấu hình của tiến trình `reconciler` sau khi đọc: thời lượng đã đổi ra mili giây. */
export type ReconcilerConfig = z.infer<typeof reconcilerSchema>;

/** Đọc và kiểm tra cấu hình của tiến trình `reconciler`. */
export function loadReconcilerConfig(env: NodeJS.ProcessEnv): ReconcilerConfig {
  return loadConfig(reconcilerSchema, env);
}
