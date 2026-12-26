import type { NextFunction, Request, Response } from 'express';
import {
  ApiError,
  type ApiErrorCode,
} from '../../../platform/http/api-error.js';

/**
 * Mỗi request có body được tính ít nhất chừng này, dù body nhỏ hơn. Nhờ vậy một ngân sách duy nhất giới hạn
 * được cả hai: số request nhỏ cùng lúc và tổng dung lượng của request lớn.
 *
 * Không đặt cao hơn: request nhỏ xếp hàng thì tốn rất ít, còn từ chối sớm thì App gửi lại ngay và `api` mất
 * sức để từ chối. Đo với 4.200 kết nối dồn dập: 8 KiB nhận được 1.310 sự kiện/giây, 32 KiB chỉ còn 555.
 */
const MIN_WEIGHT_BYTES = 8 * 1024;
/**
 * Giữ câu trả lời từ chối lại chừng này. App nào không theo `Retry-After` mà gửi lại ngay thì vẫn bị chậm lại,
 * nên `api` còn sức để nhận. Đo với 9.000 kết nối dồn dập: trả lời ngay thì nhận được 200–550 sự kiện/giây,
 * giữ một giây thì 780–1.290.
 */
const REFUSAL_DELAY_MS = 1_000;
/** Một App được dùng tối đa chừng này phần ngân sách, để App gửi ồ ạt không đẩy App khác ra ngoài. */
export const APP_SHARE = 0.5;

/** Số giây App nên chờ trước khi gửi lại lúc quá tải (header `Retry-After`). */
export const RETRY_AFTER_SECONDS = '1';

/** Cấu hình của cổng. */
export interface RequestGateOptions {
  /** Tổng dung lượng body được xử lý cùng lúc (`MAX_IN_FLIGHT_BODY_BYTES`). */
  budgetBytes: number;
  /** Body lớn nhất được nhận (`MAX_BODY_BYTES`). */
  maxBodyBytes: number;
}

/** Request có gửi kèm body không. */
export function hasBody({ headers }: Pick<Request, 'headers'>): boolean {
  return (
    headers['content-length'] !== undefined ||
    headers['transfer-encoding'] !== undefined
  );
}

/**
 * Cổng chịu tải của `api` (BP-04): chỉ nhận tới mức xử lý được, phần dư bị từ chối bằng `429`.
 *
 * Không có cổng này thì request dư xếp hàng trong bộ nhớ: ai cũng chờ lâu dần, và đủ nhiều request lớn thì
 * tiến trình hết bộ nhớ rồi chết, kéo theo cả những request đang xử lý dở (đã thử).
 *
 * Chỉ tính request có body. Request đọc và `/healthz`, `/readyz` không bị chặn, nên lúc quá tải hệ thống giám
 * sát vẫn thấy tiến trình còn sống.
 */
export class RequestGate {
  private used = 0;
  private readonly usedByApp = new Map<string, number>();

  constructor(private readonly options: RequestGateOptions) {}

  /** Giữ chỗ cho `request` tới khi `response` đóng, trả `true`; hết chỗ thì trả `false`. */
  tryEnter(request: Request, response: Response): boolean {
    const weight = this.weightOf(request);
    if (this.used + weight > this.options.budgetBytes) return false;
    this.used += weight;
    // 'close' luôn xảy ra đúng một lần, kể cả khi client ngắt giữa chừng.
    response.once('close', () => (this.used -= weight));
    return true;
  }

  /** Giữ chỗ trong phần của `appId`; hết phần thì ném `429 too_many_requests`. */
  enterApp(appId: string, request: Request, response: Response): void {
    const weight = this.weightOf(request);
    const used = (this.usedByApp.get(appId) ?? 0) + weight;
    if (used > this.options.budgetBytes * APP_SHARE) {
      throw new ApiError(
        429,
        'too_many_requests',
        'too many requests in progress for this app, retry later',
      );
    }
    this.usedByApp.set(appId, used);
    response.once('close', () => {
      const left = this.usedByApp.get(appId)! - weight;
      if (left > 0) this.usedByApp.set(appId, left);
      else this.usedByApp.delete(appId);
    });
  }

  /**
   * Chỗ mà request chiếm. Không khai độ dài (gửi từng khúc) thì tính theo mức tối đa. Khai lớn hơn mức tối đa
   * cũng chỉ tính mức tối đa: phần vượt không bao giờ được đọc.
   */
  private weightOf({ headers }: Request): number {
    const declared = Number(headers['content-length'] ?? Infinity);
    return Math.max(
      Math.min(declared, this.options.maxBodyBytes),
      MIN_WEIGHT_BYTES,
    );
  }
}

/** Phản hồi khi hết chỗ, dựng sẵn một lần. */
const OVERLOADED_BODY = JSON.stringify({
  error: {
    code: 'overloaded',
    message: 'the service is at capacity, retry later',
  } satisfies { code: ApiErrorCode; message: string },
});

/**
 * Middleware chạy TRƯỚC khi kiểm key và đọc body: người không có key cũng không làm `api` quá tải được. Phần
 * của từng App thì phải biết App là ai, nên `JsonBodyInterceptor` lo sau khi kiểm key.
 *
 * Tự trả `429` chứ không ném lỗi cho filter toàn cục: lúc quá tải có thể phải từ chối hàng nghìn request mỗi
 * giây, và mỗi phần CPU dùng để từ chối là bớt đi phần dùng để nhận.
 */
export function requestGateMiddleware(gate: RequestGate) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!hasBody(request) || gate.tryEnter(request, response)) {
      next();
      return;
    }
    // Vừa nhận vừa bỏ body, không giữ gì trong bộ nhớ suốt lúc chờ.
    request.resume();
    setTimeout(() => {
      if (response.destroyed) return; // client đã bỏ đi
      response.writeHead(429, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(OVERLOADED_BODY),
        'Retry-After': RETRY_AFTER_SECONDS,
      });
      response.end(OVERLOADED_BODY);
    }, REFUSAL_DELAY_MS);
  };
}
