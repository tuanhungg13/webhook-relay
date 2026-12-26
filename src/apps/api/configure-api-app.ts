import type { Server } from 'node:http';
import type { INestApplication, NestApplicationOptions } from '@nestjs/common';
import type { Logger } from '../../platform/logger.js';
import { ApiExceptionFilter } from './http/api-exception.filter.js';
import { JsonBodyInterceptor } from './http/json-body.js';
import { RequestGate, requestGateMiddleware } from './http/request-gate.js';
import { requestIdMiddleware } from './http/request-id.js';

/**
 * Tùy chọn khi tạo app Nest: tắt body-parser mặc định (nó không dừng đọc khi body vượt
 * giới hạn, D-16) để `JsonBodyInterceptor` tự đọc body.
 */
export const API_APP_OPTIONS: NestApplicationOptions = { bodyParser: false };

/** Thời hạn để client gửi xong cả request, header lẫn body (spec 09, chống slowloris). */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Nhịp Node quét các kết nối quá hạn. Mặc định là 30 giây, tức là thời hạn 10 giây có thể thành 40
 * giây; quét mỗi giây thì sai số còn tối đa một giây.
 */
const TIMEOUT_CHECK_INTERVAL_MS = 1_000;

/** Tùy chọn của `configureApiApp`. */
export interface ApiHttpOptions {
  logger: Logger;
  maxBodyBytes: number;
  maxInFlightBodyBytes: number;
  /** Chỉ để test rút ngắn thời hạn nhận request. */
  requestTimeoutMs?: number;
}

/**
 * Gắn phần HTTP chung vào app `api`: mã request, cổng chịu tải, đọc body có giới hạn, filter lỗi toàn cục,
 * thời hạn nhận request (quá hạn thì Node tự trả `408` và đóng kết nối).
 *
 * `main` và test cùng gọi hàm này để hai bên không lệch nhau. Một request đi qua theo thứ tự: mã request (để
 * mọi phản hồi, kể cả lỗi, đều có `X-Request-Id`) → cổng chịu tải → kiểm key → đọc body → handler.
 * Filter đăng ký bằng `useGlobalFilters` vì đường này bắt được cả lỗi từ middleware.
 */
export function configureApiApp(
  app: INestApplication,
  options: ApiHttpOptions,
): void {
  const requestTimeout = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  // Nest tự tạo server và không cho truyền tùy chọn, nên đặt sau. Phải trước `listen`: Node đọc
  // nhịp quét đúng một lần khi bắt đầu lắng nghe.
  const server = app.getHttpServer() as Server;
  Object.assign(server, {
    requestTimeout,
    headersTimeout: requestTimeout,
    connectionsCheckingInterval: TIMEOUT_CHECK_INTERVAL_MS,
  });

  app.use(requestIdMiddleware);
  const gate = new RequestGate({
    budgetBytes: options.maxInFlightBodyBytes,
    maxBodyBytes: options.maxBodyBytes,
  });
  app.use(requestGateMiddleware(gate));
  app.useGlobalInterceptors(
    new JsonBodyInterceptor(gate, options.maxBodyBytes),
  );
  app.useGlobalFilters(new ApiExceptionFilter(options.logger));
}
