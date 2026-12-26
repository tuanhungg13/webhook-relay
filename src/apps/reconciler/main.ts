import { createPool } from '../../adapters/postgres/pool.js';
import { createRedis, whenReady } from '../../adapters/redis/client.js';
import { PostgresUndispatchedEventStore } from '../../features/ingestion/adapters/postgres/undispatched-event-store.js';
import { RedisEventQueue } from '../../features/ingestion/adapters/redis/event-queue.js';
import { RequeueUndispatchedEvents } from '../../features/ingestion/use-cases/requeue-undispatched-events.use-case.js';
import { systemClock } from '../../platform/clock.js';
import {
  exitOnFatalErrors,
  shutdownGracefully,
} from '../../platform/lifecycle.js';
import { createLogger } from '../../platform/logger.js';
import { PollingLoop } from '../../platform/polling-loop.js';
import { loadReconcilerConfig } from './config.js';

/**
 * Tiến trình `reconciler`: định kỳ tìm việc bị lạc trong Postgres rồi đẩy lại vào hàng đợi (spec 08). Không
 * nằm trên đường xử lý chính: tắt nó thì hệ thống vẫn chạy, chỉ tạm thời không tự cứu được.
 */
async function main(): Promise<void> {
  // 1. Cấu hình, logger: sai thì dừng trước khi nhận việc
  const config = loadReconcilerConfig(process.env);
  const logger = createLogger({ mode: 'reconciler', level: config.LOG_LEVEL });
  exitOnFatalErrors(logger);

  // 2. Ghép adapter vào use case và vòng hẹn giờ
  const pool = createPool(config, logger);
  const redis = createRedis(config, logger);
  const requeueEvents = new RequeueUndispatchedEvents(
    new PostgresUndispatchedEventStore(pool),
    new RedisEventQueue(redis, config.STREAM_MAXLEN),
    systemClock,
    config.RECONCILE_STALE_AFTER,
  );
  const loop = new PollingLoop(
    async () => {
      // Redis đang mất kết nối thì bỏ lượt: ghi dấu "đã đẩy lại" mà không đẩy được chỉ làm sự kiện phải
      // chờ thêm một khoảng nữa.
      if (!redis.isReady) return 'idle';
      const { requeued, full } = await requeueEvents.execute();
      if (requeued > 0) {
        logger.warn({ task: 'undispatched', requeued }, 'lost work requeued');
      }
      return full ? 'more' : 'idle';
    },
    { idleMs: config.RECONCILE_INTERVAL, logger },
  );

  // 3. Dừng êm: chờ lượt đang chạy xong rồi mới đóng kết nối
  shutdownGracefully(
    async () => {
      await loop.stop();
      redis.destroy();
      await pool.end();
    },
    { timeoutMs: config.SHUTDOWN_TIMEOUT, logger },
  );

  // 4. Nối được Redis rồi mới bắt đầu
  await whenReady(redis);
  loop.start();
  logger.info({ interval_ms: config.RECONCILE_INTERVAL }, 'reconciler started');
}

main().catch((error: unknown) => {
  // Lúc lỗi, logger có thể chưa kịp tạo (vd cấu hình sai), nên in thẳng ra stderr.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
