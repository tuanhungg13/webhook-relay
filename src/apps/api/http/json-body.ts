import type {
  CallHandler,
  ExecutionContext,
  NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import getRawBody from 'raw-body';
import type { Observable } from 'rxjs';
import { ApiError } from '../../../platform/http/api-error.js';
import { authenticatedAppOf } from '../../../platform/http/current-app.js';
import { hasBody, type RequestGate } from './request-gate.js';

/**
 * Đọc body JSON của request, giới hạn `maxBytes` byte (ING-01).
 *
 * Là interceptor chứ không phải middleware vì Nest chạy theo thứ tự middleware → guard → interceptor: nhờ vậy
 * key được kiểm TRƯỚC khi đọc body, và người không có key không bắt `api` giữ body của họ trong bộ nhớ.
 *
 * Không dùng body-parser của Nest vì khi body vượt giới hạn nó vẫn đọc bỏ hết phần còn lại
 * rồi mới trả 413: client khai Content-Length lớn mà gửi chậm thì treo mãi (D-16).
 * `raw-body` dừng đọc ngay khi vượt giới hạn.
 *
 * Kết quả đặt vào `request.body`:
 * - không có body (không có Content-Length lẫn Transfer-Encoding) hoặc body rỗng: `undefined`;
 * - có body: giá trị JSON đã parse. Không kiểm `Content-Type`.
 * Lỗi: vượt giới hạn → `ApiError` 413; JSON hỏng hoặc lỗi đọc khác → `ApiError` 400.
 * Body nén (`Content-Encoding: gzip`) không được giải nén nên rơi vào 400.
 */
export class JsonBodyInterceptor implements NestInterceptor {
  constructor(
    private readonly gate: RequestGate,
    private readonly maxBytes: number,
  ) {}

  /** Giữ chỗ trong phần của App, đọc body, rồi mới cho chạy handler. */
  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    if (hasBody(request)) {
      const app = authenticatedAppOf(request);
      if (app) {
        this.gate.enterApp(app.appId, request, http.getResponse<Response>());
      }
      request.body = await readJsonBody(request, this.maxBytes);
    }
    return next.handle();
  }
}

/** Đọc và parse body; xem `JsonBodyInterceptor` về các trường hợp. */
async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<unknown> {
  const text = await getRawBody(request, {
    limit: maxBytes,
    length: request.headers['content-length'],
    encoding: 'utf8',
  }).catch((error: unknown) => {
    throw toBodyReadError(error);
  });
  if (text === '') return undefined;

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, 'invalid_json', 'request body is not valid JSON');
  }
}

/** Đổi lỗi của `raw-body` sang `ApiError`: quá lớn → 413, mọi lỗi đọc khác → 400. */
function toBodyReadError(error: unknown): ApiError {
  const type = (error as { type?: unknown } | null)?.type;
  if (type === 'entity.too.large') {
    return new ApiError(413, 'payload_too_large', 'request body is too large');
  }
  return new ApiError(400, 'invalid_json', 'request body could not be read');
}
