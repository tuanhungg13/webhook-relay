import http from 'node:http';
import { sleep, type TestApp } from './system-client.ts';

/**
 * Phần bắn tải của `tools/load.ts`: gửi sự kiện theo LỊCH cố định, không chờ hệ thống trả lời rồi mới gửi
 * tiếp. Độ trễ tính từ giờ lẽ ra phải gửi: hệ thống chậm làm request sau bị lùi thì phần lùi đó cũng là chậm.
 */

/** Số customer; sự kiện chia đều cho họ. */
export const CUSTOMERS = 10;
/** Loại sự kiện dùng cho cả bài. */
export const EVENT_TYPE = 'order.created';
/** Nhịp kiểm tra xem tới giờ gửi request nào. */
const TICK_MS = 2;
/** Gửi trễ hơn lịch chừng này là máy tạo tải không kịp. */
const LATE_MS = 50;
/**
 * Số kết nối tối đa tới `api`. Dùng `node:http` chứ không phải `fetch`: bắn lẻ 1.000 request/giây thì `fetch`
 * tốn hơn gấp đôi CPU và tự nghẽn (đã đo).
 */
export const MAX_SOCKETS = 256;
/** Hạn chờ một request; dài hơn bình thường vì đang cố tình làm hệ thống quá tải. */
export const REQUEST_TIMEOUT_MS = 20_000;

/** Nơi bắn tới và hình dạng của tải, giữ nguyên qua mọi mức. */
export interface LoadTarget {
  app: TestApp;
  apiUrl: string;
  receiverUrls: string[];
  /** Đường dẫn của mọi endpoint ở mock receiver. */
  paths: string[];
  /** Số sự kiện mỗi request; 1 thì gọi `POST /v1/events`. */
  batch: number;
  /** Số endpoint mỗi customer, tức là số webhook mỗi sự kiện; 0 là chỉ đo cửa vào. */
  endpoints: number;
  agent: http.Agent;
}

/** Lịch của một mức tải; các mốc là mili giây tính từ 1970, cùng đồng hồ với mock receiver. */
export interface Schedule {
  rate: number;
  startAt: number;
  /** Hết phần làm nóng: từ đây mới tính vào số đo. */
  measureFrom: number;
  endAt: number;
}

/** Sổ của bên gửi. */
export interface SendLog {
  /** Giờ lẽ ra phải gửi của từng sự kiện đã được nhận. */
  dueAt: Map<string, number>;
  /** Mỗi request thành công một dòng. */
  answers: Completion[];
  refused: Record<string, number>;
  /** Số request trong phần được tính, và số bị gửi trễ trong đó. */
  requests: number;
  lateRequests: number;
}

/** Một việc đã xong: lẽ ra bắt đầu lúc nào, xong lúc nào, tính là mấy đơn vị. */
export interface Completion {
  dueAt: number;
  doneAt: number;
  weight: number;
}

/** Cộng một vào ô `name` của `counts`. */
function count(counts: Record<string, number>, name: string): void {
  counts[name] = (counts[name] ?? 0) + 1;
}

/** Gửi một `POST` bằng key của App; lỗi mạng hoặc quá hạn thì ném. */
function post(
  target: LoadTarget,
  path: string,
  body: unknown,
): Promise<{ status: number; text: string }> {
  const bytes = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const request = http.request(
      target.apiUrl + path,
      {
        method: 'POST',
        agent: target.agent,
        headers: {
          authorization: `Bearer ${target.app.key}`,
          'content-type': 'application/json',
          'content-length': bytes.length,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(bytes);
  });
}

/** Số thứ tự sự kiện, tăng suốt cả lượt chạy để khóa idempotency không bao giờ trùng. */
let eventNumber = 0;

/** Dựng một sự kiện khoảng 300 byte. */
function nextEvent(appId: string) {
  const n = eventNumber++;
  return {
    customer_id: `c${n % CUSTOMERS}`,
    type: EVENT_TYPE,
    payload: { n, text: 'x'.repeat(200) },
    idempotency_key: `${appId}-${n}`,
  };
}

/** Gửi một request lẽ ra phải đi lúc `dueAt` và ghi kết quả vào `log`; không bao giờ ném lỗi. */
async function sendRequest(
  target: LoadTarget,
  dueAt: number,
  log: SendLog,
): Promise<void> {
  const { batch, app } = target;
  const events = Array.from({ length: batch }, () => nextEvent(app.appId));
  try {
    const { status, text } =
      batch === 1
        ? await post(target, '/v1/events', events[0])
        : await post(target, '/v1/events/batch', { events });
    if (status !== 202) return count(log.refused, String(status));

    const doneAt = Date.now();
    const answer = JSON.parse(text) as {
      id?: string;
      data?: { id?: string }[];
    };
    // Sự kiện nào của lô bị từ chối riêng thì không có `id`.
    const accepted = (answer.data ?? [answer]).filter(({ id }) => id);
    for (const { id } of accepted) log.dueAt.set(id!, dueAt);
    log.answers.push({ dueAt, doneAt, weight: accepted.length });
    for (let i = accepted.length; i < batch; i++) count(log.refused, 'event');
  } catch (error) {
    const { code, name } = error as Error & { code?: string | number };
    count(log.refused, typeof code === 'string' ? code : name);
  }
}

/** Bắn đúng lịch, rồi chờ mọi request có kết quả. */
export async function sendOnSchedule(
  target: LoadTarget,
  schedule: Schedule,
): Promise<SendLog> {
  const log: SendLog = {
    dueAt: new Map(),
    answers: [],
    refused: {},
    requests: 0,
    lateRequests: 0,
  };
  const { startAt, measureFrom, endAt, rate } = schedule;
  const intervalMs = (target.batch * 1_000) / rate;
  const running: Promise<void>[] = [];
  let dueAt = startAt;
  for (let n = 1; dueAt < endAt;) {
    // Gửi hết những gì đã tới giờ; chờ dài hơn một nhịp thì vòng này gửi bù.
    for (; dueAt < endAt && dueAt <= Date.now(); n++) {
      if (dueAt >= measureFrom) {
        log.requests++;
        if (Date.now() - dueAt > LATE_MS) log.lateRequests++;
      }
      running.push(sendRequest(target, dueAt, log));
      dueAt = startAt + n * intervalMs;
    }
    await sleep(TICK_MS);
  }
  await Promise.all(running);
  return log;
}
