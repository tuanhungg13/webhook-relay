import http from 'node:http';
import { type EventLoopUtilization, performance } from 'node:perf_hooks';
import { Webhook } from 'standardwebhooks';

/**
 * Mock receiver: đóng vai người nhận webhook khi chạy thử cả hệ thống (spec 12, MCK-01, MCK-02).
 *
 * Xác minh chữ ký bằng thư viện chính thức của Standard Webhooks chứ không dùng hàm ký của dự án:
 * nếu dự án hiểu sai chuẩn thì bên kiểm không được sai theo (D-27).
 *
 * Node chạy thẳng file `.ts` này (`node tools/mock-receiver.ts`), nên file không dùng cú pháp cần biên dịch
 * như `enum`.
 */

/** Cổng lắng nghe khi chạy như một tiến trình. */
const PORT = 8081;
/**
 * Số kết nối mới mà hệ điều hành giữ hộ khi chưa kịp nhận, giống `api` (D-35). Mặc định của Node là 511: đo tải
 * thì hàng trăm kết nối tới cùng lúc bị rớt, và `worker` tưởng người nhận chết.
 */
const LISTEN_BACKLOG = 4096;
/** Các đường dẫn điều khiển bắt đầu bằng tiền tố này, để không lẫn với đường dẫn nhận webhook. */
const CONTROL_PREFIX = '/_control/';
/** `/status/{mã}`: luôn trả đúng mã đó. Bỏ 1xx vì đó không phải phản hồi cuối của HTTP. */
const STATUS_PATH = /^\/status\/([2-5]\d\d)$/;

/** Sổ ghi của một đường dẫn: request bị từ chối vì chữ ký, và giờ nhận của từng `webhook-id`. */
interface PathLog {
  badSignature: number;
  receivedAt: Map<string, string[]>;
}

/**
 * Thống kê theo đường dẫn; khóa là đường dẫn kèm query, vd `/ok?ep=1`.
 *
 * `received` chỉ đếm request đúng chữ ký; `duplicates` là phần nhận lại cùng một `webhook-id`;
 * `received_at` là giờ nhận (RFC 3339) theo từng `webhook-id`.
 */
export type ReceiverStats = Record<
  string,
  {
    received: number;
    duplicates: number;
    bad_signature: number;
    received_at: Record<string, string[]>;
  }
>;

/** Tiến độ, đủ nhẹ để hỏi mỗi giây lúc đo tải (`ReceiverStats` trả cả sổ ghi). */
export interface ReceiverProgress {
  /** Số webhook khác nhau đã nhận đúng chữ ký, cộng mọi đường dẫn; nhận trùng không tính thêm. */
  received: number;
  /** Phần thời gian tiến trình bận, 0 tới 1, tính từ lần hỏi trước. Gần 1 là chính receiver đang nghẽn. */
  busy: number;
}

/** Trạng thái của một receiver, chỉ nằm trong bộ nhớ: tắt đi là mất. */
interface ReceiverState {
  /** Bộ xác minh theo đường dẫn kèm query; mỗi endpoint một secret nên một đường dẫn riêng. */
  verifiers: Map<string, Webhook>;
  logs: Map<string, PathLog>;
  /** Xem `ReceiverProgress.received`. */
  received: number;
  /** Mốc đo độ bận ở lần hỏi tiến độ trước. */
  utilization: EventLoopUtilization;
}

/** Đọc hết body thành `Buffer`: chữ ký tính trên byte, đổi sang chuỗi trước là có thể sai. */
async function readBody(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Mã HTTP mà đường dẫn quy định, bỏ qua query: `/ok` → 200, `/status/500` → 500, lạ → 404. */
function statusFor(url: string): number {
  const { pathname } = new URL(url, 'http://receiver');
  if (pathname === '/ok') return 200;
  const match = STATUS_PATH.exec(pathname);
  return match ? Number(match[1]) : 404;
}

/** Sổ ghi của `url`, chưa có thì tạo. */
function logOf(state: ReceiverState, url: string): PathLog {
  const log = state.logs.get(url) ?? { badSignature: 0, receivedAt: new Map() };
  state.logs.set(url, log);
  return log;
}

/** Đổi sổ ghi sang dạng JSON trả ra ngoài. */
function toStats(logs: ReceiverState['logs']): ReceiverStats {
  return Object.fromEntries(
    Array.from(logs, ([url, log]) => {
      const received = [...log.receivedAt.values()].flat().length;
      return [
        url,
        {
          received,
          duplicates: received - log.receivedAt.size,
          bad_signature: log.badSignature,
          received_at: Object.fromEntries(log.receivedAt),
        },
      ];
    }),
  );
}

/** Tiến độ hiện tại, và đặt lại mốc đo độ bận. */
function takeProgress(state: ReceiverState): ReceiverProgress {
  const now = performance.eventLoopUtilization();
  const { utilization } = performance.eventLoopUtilization(
    now,
    state.utilization,
  );
  state.utilization = now;
  return { received: state.received, busy: utilization };
}

/**
 * API điều khiển:
 * - `PUT /_control/secrets` với `{"path", "secret"}`: đăng ký secret của một đường dẫn → `204`.
 *   JSON hỏng hay secret sai dạng thì ném lỗi, bên gọi trả `400`.
 * - `GET /_control/stats`: thống kê, xem `ReceiverStats`.
 * - `GET /_control/progress`: tiến độ, xem `ReceiverProgress`.
 * - `GET /_control/health`: `200`, cho healthcheck của Docker.
 */
function control(
  state: ReceiverState,
  request: http.IncomingMessage,
  body: Buffer,
): { status: number; text?: string } {
  switch (`${request.method} ${request.url}`) {
    case 'PUT /_control/secrets': {
      const input = JSON.parse(body.toString()) as Record<string, unknown>;
      if (typeof input.path !== 'string' || typeof input.secret !== 'string') {
        throw new Error('path and secret must be strings');
      }
      state.verifiers.set(input.path, new Webhook(input.secret));
      return { status: 204 };
    }
    case 'GET /_control/stats':
      return { status: 200, text: JSON.stringify(toStats(state.logs)) };
    case 'GET /_control/progress':
      return { status: 200, text: JSON.stringify(takeProgress(state)) };
    case 'GET /_control/health':
      return { status: 200, text: 'ok' };
    default:
      return { status: 404 };
  }
}

/**
 * Nhận một webhook: chữ ký sai, thiếu header, quá 5 phút hoặc đường dẫn chưa đăng ký secret → `401`
 * và chỉ đếm là sai chữ ký; đúng thì ghi giờ nhận rồi trả mã mà đường dẫn quy định.
 */
function receive(
  state: ReceiverState,
  request: http.IncomingMessage,
  body: Buffer,
): number {
  const url = request.url ?? '/';
  const log = logOf(state, url);
  try {
    const verifier = state.verifiers.get(url);
    if (!verifier) throw new Error('no secret registered for this path');
    verifier.verify(body, request.headers as Record<string, string>);
  } catch {
    log.badSignature += 1;
    return 401;
  }
  // `verify` đã bảo đảm có header `webhook-id`.
  const id = String(request.headers['webhook-id']);
  const times = log.receivedAt.get(id) ?? [];
  if (times.length === 0) state.received += 1;
  log.receivedAt.set(id, [...times, new Date().toISOString()]);
  return statusFor(url);
}

/** Tạo server của mock receiver, chưa lắng nghe. Mỗi lần gọi có sổ ghi riêng. */
export function createMockReceiver(): http.Server {
  const state: ReceiverState = {
    verifiers: new Map(),
    logs: new Map(),
    received: 0,
    utilization: performance.eventLoopUtilization(),
  };

  /** Xử lý một request; ném lỗi khi lệnh điều khiển sai hoặc bên gửi ngắt giữa chừng. */
  async function handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const body = await readBody(request);
    if (request.url?.startsWith(CONTROL_PREFIX)) {
      const { status, text } = control(state, request, body);
      response.writeHead(status).end(text);
      return;
    }
    response.writeHead(receive(state, request, body)).end('mock receiver');
  }

  return http.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(400).end(String(error));
    });
  });
}

// Chỉ lắng nghe khi file được chạy trực tiếp, không phải khi test import.
if (import.meta.main) {
  const server = createMockReceiver();
  server.listen({ port: PORT, backlog: LISTEN_BACKLOG }, () =>
    console.log(`mock receiver on port ${PORT}`),
  );
  // Node chạy làm tiến trình số 1 trong container thì phải tự xử lý tín hiệu dừng.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      server.closeAllConnections();
      server.close();
    });
  }
}
