import { type DestinationStream, pino, type Logger } from 'pino';

export type { Logger };

/** Số hiệu file của stdout. */
const STDOUT_FD = 1;

/**
 * Tạo logger JSON có cấu trúc với các trường chuẩn của spec 11: time, level, msg, mode.
 *
 * Ghi ra stdout kiểu đồng bộ (OBS-03): mặc định của pino là bất đồng bộ, nên khi tiến trình bị kill
 * cứng (SIGKILL, hết bộ nhớ) sẽ mất mấy dòng cuối, đúng những dòng cho biết vì sao nó chết.
 * `destination` chỉ để test đọc lại log. Trường `err` luôn đi qua `errorForLog` (SEC-13).
 */
export function createLogger(
  options: { mode: string; level: string },
  destination: DestinationStream = pino.destination({
    dest: STDOUT_FD,
    sync: true,
  }),
): Logger {
  return pino(
    {
      level: options.level,
      base: { mode: options.mode },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
      },
      serializers: { err: errorForLog },
    },
    destination,
  );
}

/**
 * Phần của lỗi được phép vào log: loại, mã, thông báo, stack (gồm cả các lỗi gốc trong `cause`).
 *
 * Mặc định pino ghi MỌI trường của lỗi. Lỗi của `pg` có `detail` chứa nguyên dòng dữ liệu (kèm
 * webhook secret, payload) và `client` chứa cả đối tượng kết nối, nên chỉ lấy đúng các trường biết là
 * an toàn (SEC-13). Giá trị không phải `Error` chỉ ghi dạng chữ.
 */
function errorForLog(error: unknown): object {
  if (!(error instanceof Error)) return errorFields(error);
  const { type, message, stack } = pino.stdSerializers.err(error);
  return { ...errorFields(error), type, message, stack };
}

/**
 * Chỉ lấy `code` và `message` của lỗi để log. Không log nguyên đối tượng lỗi: lỗi ràng buộc của
 * `pg` có trường `detail` chứa cả dòng dữ liệu (có thể có secret), không được vào log (SEC-13).
 */
export function errorFields(error: unknown): {
  code?: string;
  message: string;
} {
  if (!(error instanceof Error)) return { message: String(error) };
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string'
    ? { code, message: error.message }
    : { message: error.message };
}
