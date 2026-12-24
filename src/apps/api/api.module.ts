import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import pg from 'pg';
import { PostgresAccessStore } from '../../features/access/adapters/postgres/access-store.js';
import { PostgresDeliveryQueryStore } from '../../features/delivery/adapters/postgres/delivery-query-store.js';
import { PostgresPendingDeliveryStore } from '../../features/delivery/adapters/postgres/pending-delivery-store.js';
import { PostgresEndpointContracts } from '../../features/endpoints/adapters/postgres/endpoint-contracts.js';
import { PostgresEndpointStore } from '../../features/endpoints/adapters/postgres/endpoint-store.js';
import { PostgresEventContracts } from '../../features/ingestion/adapters/postgres/event-contracts.js';
import { PostgresEventStore } from '../../features/ingestion/adapters/postgres/event-store.js';
import { AuthenticateApiKey } from '../../features/access/use-cases/authenticate-api-key.use-case.js';
import {
  DeliveriesController,
  DELIVERY_USE_CASES,
  type DeliveryUseCases,
} from '../../features/delivery/http/deliveries.controller.js';
import { FanOutEvent } from '../../features/delivery/use-cases/fan-out-event.use-case.js';
import { GetDelivery } from '../../features/delivery/use-cases/get-delivery.use-case.js';
import { ListDeliveries } from '../../features/delivery/use-cases/list-deliveries.use-case.js';
import { OwnedDeliveries } from '../../features/delivery/use-cases/owned-deliveries.js';
import { type HostCheckDeps } from '../../features/endpoints/use-cases/check-endpoint-host.js';
import { CreateEndpoint } from '../../features/endpoints/use-cases/create-endpoint.use-case.js';
import { DeleteEndpoint } from '../../features/endpoints/use-cases/delete-endpoint.use-case.js';
import { DisableEndpoint } from '../../features/endpoints/use-cases/disable-endpoint.use-case.js';
import { EnableEndpoint } from '../../features/endpoints/use-cases/enable-endpoint.use-case.js';
import { GetEndpoint } from '../../features/endpoints/use-cases/get-endpoint.use-case.js';
import {
  ENDPOINT_USE_CASES,
  type EndpointUseCases,
  EndpointsController,
} from '../../features/endpoints/http/endpoints.controller.js';
import {
  EventsController,
  INGESTION_USE_CASES,
  type IngestionUseCases,
} from '../../features/ingestion/http/events.controller.js';
import { GetEvent } from '../../features/ingestion/use-cases/get-event.use-case.js';
import { IngestEvent } from '../../features/ingestion/use-cases/ingest-event.use-case.js';
import { ListEvents } from '../../features/ingestion/use-cases/list-events.use-case.js';
import { ListEndpoints } from '../../features/endpoints/use-cases/list-endpoints.use-case.js';
import { RotateEndpointSecret } from '../../features/endpoints/use-cases/rotate-endpoint-secret.use-case.js';
import { UpdateEndpoint } from '../../features/endpoints/use-cases/update-endpoint.use-case.js';
import { systemClock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import { ApiKeyGuard } from './http/api-key.guard.js';
import { HealthController } from './health.controller.js';
import { LOGGER } from './logger.token.js';
import { ReadinessController } from './readiness.controller.js';

/**
 * Cấu hình của các use case endpoint, lấy từ `ALLOW_INSECURE_HTTP`,
 * `ENDPOINTS_PER_CUSTOMER_MAX` và `SECRET_ROTATION_GRACE` (đã đổi ra mili giây).
 */
export interface EndpointsConfig {
  allowInsecureHttp: boolean;
  maxPerCustomer: number;
  rotationGraceMs: number;
}

/** Cấu hình của các use case sự kiện, lấy từ `IDEMPOTENCY_TTL` (đã đổi ra mili giây). */
export interface IngestionConfig {
  idempotencyTtlMs: number;
}

/** Thứ module `api` cần từ bên ngoài: kết nối Postgres, logger và cấu hình, do `main` (hoặc test) tạo. */
export interface ApiModuleOptions {
  pool: pg.Pool;
  logger: Logger;
  endpoints: EndpointsConfig;
  /** Bộ phân giải DNS và `SSRF_ALLOWLIST` đã parse, để chặn endpoint trỏ vào IP nội bộ. */
  hostCheck: HostCheckDeps;
  ingestion: IngestionConfig;
}

/**
 * Composition root của tiến trình `api`: lắp use case và guard vào adapter.
 *
 * Guard đăng ký toàn cục (`APP_GUARD`) và mặc định bắt xác thực: route mới tự được bảo vệ,
 * chỉ route có `@Public()` mới được bỏ qua.
 */
@Module({})
export class ApiModule {
  /** Tạo module với pool, logger và cấu hình cụ thể; mọi phụ thuộc ngoài được truyền vào đây. */
  static register(options: ApiModuleOptions): DynamicModule {
    return {
      module: ApiModule,
      controllers: [
        HealthController,
        ReadinessController,
        EndpointsController,
        EventsController,
        DeliveriesController,
      ],
      providers: [
        { provide: pg.Pool, useValue: options.pool },
        { provide: LOGGER, useValue: options.logger },
        {
          provide: AuthenticateApiKey,
          useFactory: () =>
            new AuthenticateApiKey(new PostgresAccessStore(options.pool)),
        },
        {
          provide: ENDPOINT_USE_CASES,
          useFactory: () =>
            endpointUseCases(
              options.pool,
              options.endpoints,
              options.hostCheck,
            ),
        },
        {
          provide: INGESTION_USE_CASES,
          useFactory: () => ingestionUseCases(options.pool, options.ingestion),
        },
        {
          provide: DELIVERY_USE_CASES,
          useFactory: () => deliveryUseCases(options.pool),
        },
        { provide: APP_GUARD, useClass: ApiKeyGuard },
      ],
    };
  }
}

/** Lắp tám use case endpoint vào cùng một `PostgresEndpointStore` và đồng hồ thật. */
function endpointUseCases(
  pool: pg.Pool,
  config: EndpointsConfig,
  hostCheck: HostCheckDeps,
): EndpointUseCases {
  const store = new PostgresEndpointStore(pool);
  return {
    create: new CreateEndpoint(store, systemClock, config, hostCheck),
    get: new GetEndpoint(store),
    list: new ListEndpoints(store),
    update: new UpdateEndpoint(store, systemClock, config, hostCheck),
    delete: new DeleteEndpoint(store, systemClock),
    disable: new DisableEndpoint(store, systemClock),
    enable: new EnableEndpoint(store, systemClock),
    rotateSecret: new RotateEndpointSecret(store, systemClock, config),
  };
}

/**
 * Lắp ba use case sự kiện vào cùng một `PostgresEventStore` và đồng hồ thật. Hai phần của module
 * delivery được cắm vào qua contract của ingestion: tạo delivery khi nhận sự kiện (`FanOutEvent`)
 * và đọc delivery tóm tắt khi xem sự kiện.
 */
function ingestionUseCases(
  pool: pg.Pool,
  config: IngestionConfig,
): IngestionUseCases {
  const store = new PostgresEventStore(pool);
  return {
    ingest: new IngestEvent(
      store,
      systemClock,
      config,
      new FanOutEvent(
        new PostgresEndpointContracts(pool),
        new PostgresPendingDeliveryStore(),
      ),
    ),
    get: new GetEvent(store, new PostgresDeliveryQueryStore(pool)),
    list: new ListEvents(store),
  };
}

/** Lắp hai use case đọc delivery; `OwnedDeliveries` kiểm quyền qua contract của endpoints và ingestion. */
function deliveryUseCases(pool: pg.Pool): DeliveryUseCases {
  const deliveries = new OwnedDeliveries(
    new PostgresDeliveryQueryStore(pool),
    new PostgresEndpointContracts(pool),
    new PostgresEventContracts(pool),
  );
  return {
    get: new GetDelivery(deliveries),
    list: new ListDeliveries(deliveries),
  };
}
