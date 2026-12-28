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
import { APP_SHARE } from './http/request-gate.js';

/**
 * Đọc địa chỉ lắng nghe dạng ":8080" hoặc "127.0.0.1:8080" ra `{ host, port }`.
 * Không ghi host thì nghe trên mọi địa chỉ mạng (0.0.0.0). Cổng phải là số nguyên 1..65535,
 * sai thì ném lỗi.
 */
export function parseListenAddress(value: string): {
  host: string;
  port: number;
} {
  const separator = value.lastIndexOf(':');
  const port = Number(value.slice(separator + 1));
  if (
    separator === -1 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error(`invalid listen address "${value}" (expected e.g. :8080)`);
  }
  return { host: value.slice(0, separator) || '0.0.0.0', port };
}

/** Kiểu zod cho biến môi trường dạng địa chỉ lắng nghe. */
const listenAddress = fromText(parseListenAddress);

/** Số kết nối Postgres mặc định của tiến trình `api`. */
const API_DEFAULT_POOL_SIZE = 10;
/** Mặc định của `MAX_BODY_BYTES`: 256 KiB. */
const DEFAULT_MAX_BODY_BYTES = 262_144;

/** Mặc định của `MAX_IN_FLIGHT_BODY_BYTES`: 16 MiB, tức khoảng 2.000 request nhỏ hoặc 64 request lớn nhất. */
const DEFAULT_MAX_IN_FLIGHT_BODY_BYTES = 16 * 1024 * 1024;
/** Mặc định của `ENDPOINTS_PER_CUSTOMER_MAX` (API-30). */
const DEFAULT_ENDPOINTS_PER_CUSTOMER_MAX = 20;

/**
 * Cấu hình của tiến trình `api`: môi trường chạy, địa chỉ lắng nghe (mặc định :8080), giới hạn
 * body, Postgres và các giới hạn của endpoint; kèm luật SEC-05.
 *
 * Phần của một App trong `MAX_IN_FLIGHT_BODY_BYTES` phải chứa nổi request lớn nhất, không thì request đó luôn
 * bị `429` dù hệ thống đang rảnh.
 */
const apiSchema = refineInsecureHttp(
  commonSchema.extend({
    ...insecureHttpFields,
    API_ADDR: listenAddress.default(parseListenAddress(':8080')),
    MAX_BODY_BYTES: positiveInt(DEFAULT_MAX_BODY_BYTES),
    MAX_IN_FLIGHT_BODY_BYTES: positiveInt(DEFAULT_MAX_IN_FLIGHT_BODY_BYTES),
    ENDPOINTS_PER_CUSTOMER_MAX: positiveInt(DEFAULT_ENDPOINTS_PER_CUSTOMER_MAX),
    SECRET_ROTATION_GRACE: duration.default(parseDurationMs('24h')),
    IDEMPOTENCY_TTL: duration.default(parseDurationMs('24h')),
    ...databaseFields(API_DEFAULT_POOL_SIZE),
  }),
).refine(
  (config) =>
    !(config.MAX_IN_FLIGHT_BODY_BYTES * APP_SHARE < config.MAX_BODY_BYTES),
  {
    path: ['MAX_IN_FLIGHT_BODY_BYTES'],
    message: 'must be at least twice MAX_BODY_BYTES',
    // Chạy cả khi biến khác đã sai, để báo mọi lỗi một lần (DEP-10).
    when: () => true,
  },
);

/** Cấu hình của tiến trình `api` sau khi đọc: thời lượng đã đổi ra mili giây. */
export type ApiConfig = z.infer<typeof apiSchema>;

/** Đọc và kiểm tra cấu hình của tiến trình `api`. */
export function loadApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  return loadConfig(apiSchema, env);
}
