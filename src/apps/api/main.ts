import { once } from 'node:events';
import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import { DnsHostResolver } from '../../adapters/dns/dns-host-resolver.js';
import { createPool } from '../../adapters/postgres/pool.js';
import {
  exitOnFatalErrors,
  shutdownGracefully,
} from '../../platform/lifecycle.js';
import { createLogger } from '../../platform/logger.js';
import { NestLogger } from '../nest-logger.js';
import { loadSsrfAllowlist } from '../ssrf-allowlist.js';
import { ApiModule } from './api.module.js';
import { loadApiConfig } from './config.js';
import { API_APP_OPTIONS, configureApiApp } from './configure-api-app.js';

/**
 * Số kết nối mới mà hệ điều hành giữ hộ trong lúc `api` chưa kịp nhận (thực tế không vượt `somaxconn` của
 * máy, thường là 4096). Mặc định của Node là 511: một App mở vài nghìn kết nối một lúc là tràn, và App khác
 * không mở nổi kết nối mới trong nhiều giây (đã đo).
 */
const LISTEN_BACKLOG = 4096;

/** Tiến trình `api`: nhận request HTTP của App. */
async function main(): Promise<void> {
  const config = loadApiConfig(process.env);
  const logger = createLogger({ mode: 'api', level: config.LOG_LEVEL });
  exitOnFatalErrors(logger);
  const ssrfAllowlist = loadSsrfAllowlist(config, logger);

  const pool = createPool(config, logger);
  const endpoints = {
    allowInsecureHttp: config.ALLOW_INSECURE_HTTP,
    maxPerCustomer: config.ENDPOINTS_PER_CUSTOMER_MAX,
    rotationGraceMs: config.SECRET_ROTATION_GRACE,
  };
  const ingestion = { idempotencyTtlMs: config.IDEMPOTENCY_TTL };
  const app = await NestFactory.create(
    ApiModule.register({
      pool,
      logger,
      endpoints,
      hostCheck: { resolver: new DnsHostResolver(), allowlist: ssrfAllowlist },
      ingestion,
    }),
    { ...API_APP_OPTIONS, logger: new NestLogger(logger) },
  );
  configureApiApp(app, {
    logger,
    maxBodyBytes: config.MAX_BODY_BYTES,
    maxInFlightBodyBytes: config.MAX_IN_FLIGHT_BODY_BYTES,
  });
  // Đóng nhận request trước, rồi mới đóng pool: request đang chạy còn cần kết nối.
  shutdownGracefully(
    async () => {
      await app.close();
      await pool.end();
    },
    { timeoutMs: config.SHUTDOWN_TIMEOUT, logger },
  );

  // `app.listen` của Nest không cho đặt `backlog` nên tự mở cổng.
  const { host, port } = config.API_ADDR;
  await app.init();
  const server = app.getHttpServer() as Server;
  server.listen({ host, port, backlog: LISTEN_BACKLOG });
  await once(server, 'listening');
  logger.info({ host, port }, 'api listening');
}

main().catch((error: unknown) => {
  // The logger may not exist yet (e.g. invalid configuration), so report on stderr.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
