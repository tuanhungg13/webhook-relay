import { createPool } from '../../adapters/postgres/pool.js';
import { createRedis, whenReady } from '../../adapters/redis/client.js';
import { PostgresOutboxStore } from '../../features/ingestion/adapters/postgres/outbox-store.js';
import { RedisEventQueue } from '../../features/ingestion/adapters/redis/event-queue.js';
import { RelayOutbox } from '../../features/ingestion/use-cases/relay-outbox.use-case.js';
import {
  exitOnFatalErrors,
  shutdownGracefully,
} from '../../platform/lifecycle.js';
import { createLogger } from '../../platform/logger.js';
import { PollingLoop } from '../../platform/polling-loop.js';
import { loadRelayConfig } from './config.js';

/**
 * Tiến trình `relay`: chuyển sự kiện vừa nhận từ outbox (Postgres) sang hàng đợi sự kiện (Redis).
 * Chạy nhiều bản cùng lúc vẫn đúng (REL-04).
 */
async function main(): Promise<void> {
  // 1. Cấu hình, logger: sai thì dừng trước khi nhận việc
  const config = loadRelayConfig(process.env);
  const logger = createLogger({ mode: 'relay', level: config.LOG_LEVEL });
  exitOnFatalErrors(logger);

  // 2. Ghép adapter vào use case và vòng hẹn giờ
  const pool = createPool(config, logger);
  // Hạn chờ này là thứ giữ cho transaction không treo khi Redis treo (REL-05).
  const redis = createRedis(
    {
      REDIS_URL: config.REDIS_URL,
      commandTimeoutMs: config.RELAY_PUBLISH_TIMEOUT,
    },
    logger,
  );
  const relay = new RelayOutbox(
    new PostgresOutboxStore(pool),
    new RedisEventQueue(redis, config.STREAM_MAXLEN),
    config.RELAY_BATCH_SIZE,
  );
  const loop = new PollingLoop(
    async () => {
      const { relayed, full } = await relay.execute();
      if (relayed > 0) logger.debug({ relayed }, 'events relayed');
      return full ? 'more' : 'idle';
    },
    { idleMs: config.RELAY_IDLE_SLEEP, logger },
  );

  // 3. Dừng êm: chờ lô đang chuyển xong rồi mới đóng kết nối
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
  logger.info({ batch_size: config.RELAY_BATCH_SIZE }, 'relay started');
}

main().catch((error: unknown) => {
  // Lúc lỗi, logger có thể chưa kịp tạo (vd cấu hình sai), nên in thẳng ra stderr.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
