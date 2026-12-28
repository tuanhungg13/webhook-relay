import { hostname } from 'node:os';
import type pg from 'pg';
import { isDatabaseUnavailable } from '../../adapters/postgres/errors.js';
import { createPool } from '../../adapters/postgres/pool.js';
import {
  createRedis,
  isRedisUnavailable,
  type Redis,
  whenReady,
} from '../../adapters/redis/client.js';
import { RedisStreamSource } from '../../adapters/redis/stream.js';
import { PostgresPendingDeliveryStore } from '../../features/delivery/adapters/postgres/pending-delivery-store.js';
import { FanOutEvent } from '../../features/delivery/use-cases/fan-out-event.use-case.js';
import { PostgresEndpointContracts } from '../../features/endpoints/adapters/postgres/endpoint-contracts.js';
import { PostgresEventContracts } from '../../features/ingestion/adapters/postgres/event-contracts.js';
import { EVENT_STREAM } from '../../features/ingestion/adapters/redis/event-queue.js';
import { systemClock } from '../../platform/clock.js';
import {
  exitOnFatalErrors,
  shutdownGracefully,
} from '../../platform/lifecycle.js';
import { createLogger, type Logger } from '../../platform/logger.js';
import { QueueConsumer } from '../../platform/queue-consumer.js';
import { type DispatcherConfig, loadDispatcherConfig } from './config.js';
import { handleEventMessage } from './handle-event-message.js';

/** Nhóm đọc của mọi bản `dispatcher`: mỗi sự kiện chỉ giao cho một bản. */
const DISPATCHER_GROUP = 'dispatcher';

/** Ghép adapter vào use case fan-out và vòng đọc hàng đợi sự kiện. */
function createConsumer(
  config: DispatcherConfig,
  connections: { pool: pg.Pool; redis: Redis; blockingRedis: Redis },
  logger: Logger,
): QueueConsumer {
  const { pool, redis, blockingRedis } = connections;
  const fanOut = new FanOutEvent({
    events: new PostgresEventContracts(pool),
    endpoints: new PostgresEndpointContracts(pool),
    store: new PostgresPendingDeliveryStore(pool),
    clock: systemClock,
  });
  const source = new RedisStreamSource(
    { redis, blockingRedis },
    {
      stream: EVENT_STREAM,
      group: DISPATCHER_GROUP,
      consumer: `${hostname()}-${process.pid}`,
      minIdleMs: config.CLAIM_MIN_IDLE,
    },
  );
  return new QueueConsumer(
    {
      source,
      handle: (body) => handleEventMessage(body, fanOut, logger),
      isOutage: (error) =>
        isDatabaseUnavailable(error) || isRedisUnavailable(error),
      logger,
    },
    {
      queue: EVENT_STREAM,
      concurrency: config.DISPATCHER_CONCURRENCY,
      reclaimIntervalMs: config.XAUTOCLAIM_INTERVAL,
      maxDeliveries: config.MAX_DELIVERY_COUNT,
    },
  );
}

/**
 * Tiến trình `dispatcher`: đọc hàng đợi sự kiện, tạo một delivery cho mỗi endpoint khớp (fan-out). Chạy
 * nhiều bản cùng lúc vẫn đúng (ARC-02).
 */
async function main(): Promise<void> {
  // 1. Cấu hình, logger: sai thì dừng trước khi nhận việc
  const config = loadDispatcherConfig(process.env);
  const logger = createLogger({ mode: 'dispatcher', level: config.LOG_LEVEL });
  exitOnFatalErrors(logger);

  // 2. Kết nối và ghép các phần
  // Mất kết quả fan-out thì sự kiện vẫn "chưa fan-out", reconciler đẩy lại (R2b) và làm lại không trùng.
  const pool = createPool(config, logger, { waitForDisk: false });
  const redis = createRedis(config, logger);
  const blockingRedis = createRedis(config, logger);
  const consumer = createConsumer(
    config,
    { pool, redis, blockingRedis },
    logger,
  );

  // 3. Dừng êm: chờ sự kiện đang xử lý xong rồi mới đóng kết nối
  shutdownGracefully(
    async () => {
      await consumer.stop();
      blockingRedis.destroy();
      redis.destroy();
      await pool.end();
    },
    { timeoutMs: config.SHUTDOWN_TIMEOUT, logger },
  );

  // 4. Nối được Redis rồi mới bắt đầu
  await Promise.all([whenReady(redis), whenReady(blockingRedis)]);
  consumer.start();
  logger.info(
    { concurrency: config.DISPATCHER_CONCURRENCY },
    'dispatcher started',
  );
}

main().catch((error: unknown) => {
  // Lúc lỗi, logger có thể chưa kịp tạo (vd cấu hình sai), nên in thẳng ra stderr.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
