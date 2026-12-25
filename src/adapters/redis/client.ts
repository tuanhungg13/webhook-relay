import {
  AbortError,
  AbortReadError,
  ClientOfflineError,
  ConnectionTimeoutError,
  createClient,
  DisconnectsClientError,
  ErrorReply,
  MultiErrorReply,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
  TimeoutError,
  TimeoutReadError,
} from 'redis';
import type { Logger } from '../../platform/logger.js';
import { isNetworkError } from '../../platform/network-errors.js';
import { backoffDelayMs, OutageLog } from '../../platform/outage.js';

/** Hạn chờ một lệnh Redis khi tiến trình không đặt riêng (NODE-02). */
export const REDIS_COMMAND_TIMEOUT_MS = 2_000;
/** Hạn chờ mở kết nối tới Redis. */
const CONNECT_TIMEOUT_MS = 3_000;

/** Kết nối Redis mà các adapter dùng. */
export type Redis = ReturnType<typeof createRedis>;

/**
 * Tạo một kết nối Redis và bắt đầu nối ngay ở nền. Không chờ nối xong: Redis chết lúc khởi động thì
 * lệnh báo lỗi ngay, còn client tự nối lại với thời gian chờ tăng dần (RES-02).
 *
 * - `disableOfflineQueue`: mất kết nối thì lệnh lỗi ngay thay vì xếp hàng vô hạn trong bộ nhớ (ING-08).
 * - `rejectInFlight`: hạn chờ tính cả lệnh ĐÃ gửi đi. Thiếu nó, Redis treo im lặng là lệnh treo mãi (đã
 *   đo). Lệnh quá hạn có thể vẫn được Redis chạy, nên mọi lệnh ở đây phải an toàn khi chạy lặp.
 */
export function createRedis(
  config: { REDIS_URL: string; commandTimeoutMs?: number },
  logger: Pick<Logger, 'error'>,
) {
  const redis = createClient({
    url: config.REDIS_URL,
    disableOfflineQueue: true,
    commandOptions: {
      timeout: config.commandTimeoutMs ?? REDIS_COMMAND_TIMEOUT_MS,
      rejectInFlight: true,
    },
    socket: {
      connectTimeout: CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries) => backoffDelayMs(retries + 1),
    },
  });
  // Không ai lắng nghe sự kiện 'error' thì Node ném lỗi ra ngoài và làm chết cả tiến trình.
  const outage = new OutageLog(logger, 'redis connection error');
  redis.on('error', (error: unknown) => outage.failed(error));
  // Chỉ lỗi khi client bị đóng lúc chưa nối được; mọi lỗi khác đã đi qua sự kiện 'error'.
  redis.connect().catch((error: unknown) => outage.failed(error));
  return redis;
}

/**
 * Chờ `redis` nối xong lần đầu; Redis đang chết thì chờ tới khi nó sống lại (lỗi nối vẫn được log). Tiến
 * trình sống nhờ hàng đợi gọi hàm này trước khi bắt đầu, để không báo lỗi giả ngay lúc khởi động.
 */
export function whenReady(redis: Redis): Promise<void> {
  if (redis.isReady) return Promise.resolve();
  return new Promise((resolve) => redis.once('ready', () => resolve()));
}

/** Các lỗi của client nghĩa là không nói chuyện được với Redis lúc này. */
const UNAVAILABLE_ERRORS = [
  AbortError,
  AbortReadError,
  ClientOfflineError,
  ConnectionTimeoutError,
  DisconnectsClientError,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
  TimeoutError,
  TimeoutReadError,
];

/**
 * Đầu câu trả lời lỗi của Redis khi nó sống nhưng chưa phục vụ được: đang nạp dữ liệu, đầy bộ nhớ
 * (`noeviction`, DEP-31), không ghi được đĩa, đang bận chạy script.
 */
const UNAVAILABLE_REPLIES = ['LOADING', 'OOM', 'MISCONF', 'BUSY '];

/**
 * Lỗi này có nghĩa là Redis tạm thời không dùng được không? Lỗi do lệnh sai (vd `WRONGTYPE`) trả
 * false: đó là lỗi của mã, thử lại cũng vô ích.
 */
export function isRedisUnavailable(error: unknown): boolean {
  // Nhiều lệnh gộp một lượt: lỗi thật nằm trong từng câu trả lời.
  if (error instanceof MultiErrorReply) {
    return error.replies.some(isRedisUnavailable);
  }
  if (error instanceof ErrorReply) {
    return UNAVAILABLE_REPLIES.some((prefix) =>
      error.message.startsWith(prefix),
    );
  }
  return (
    isNetworkError(error) ||
    UNAVAILABLE_ERRORS.some((type) => error instanceof type)
  );
}
