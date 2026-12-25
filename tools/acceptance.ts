import { execFileSync } from 'node:child_process';
import type { ReceiverStats } from './mock-receiver.js';

/**
 * Bài nghiệm thu (spec 12, Checker; tiêu chí hoàn thành giai đoạn 1 ở spec 14).
 *
 * Đứng ngoài hệ thống như một App thật: tạo endpoint, gửi sự kiện, chờ gửi xong rồi đối chiếu sổ của
 * API với sổ của mock receiver. Chỉ đọc qua HTTP, không đọc thẳng database. In `PASS` hoặc `FAIL`
 * kèm từng sai lệch; có sai lệch thì thoát mã 1 để CI đỏ (CHK-01).
 *
 * Chạy bằng `pnpm acceptance`. Node chạy thẳng file này nên chỉ được `import type` từ file khác.
 */

/** Số customer; sự kiện chia đều cho họ. */
const CUSTOMERS = 10;
/** Mỗi customer có chừng này endpoint luôn trả 200. */
const OK_ENDPOINTS_PER_CUSTOMER = 2;
/** Customer có thêm một endpoint luôn trả 500, để kiểm lịch retry. */
const FAILING_CUSTOMER = 0;
/** Số request song song khi gửi sự kiện và khi đọc lại. */
const PARALLEL = 50;
/**
 * Tốc độ gửi sự kiện. Dồn hết một lúc thì hàng đợi dài ra và lần thử lại phải xếp hàng, nên bài kiểm
 * sẽ đo sức tải thay vì đo lịch retry. Mức này bằng khoảng một nửa sức của hai worker trên máy dev.
 */
const EVENTS_PER_SECOND = 200;
/** Loại sự kiện dùng cho cả bài. */
const EVENT_TYPE = 'order.created';
/** Hạn chờ mỗi request HTTP: hệ thống treo thì bài kiểm phải báo lỗi chứ không treo theo (NODE-02). */
const HTTP_TIMEOUT_MS = 10_000;
/** Nghỉ giữa hai lần hỏi xem đã gửi xong chưa. */
const POLL_MS = 1_000;
/** Jitter của lịch retry: thời gian chờ thật nằm trong 0,9–1,1 lần lịch (RTY-01). */
const JITTER = 0.1;
/** Worker được lấy việc sớm tối đa 1 giây (D-23), nên lần thử lại có thể sớm hơn lịch chừng đó. */
const EARLY_MS = 1_000;
/** Cho phép trễ khi máy bận. Rộng tay vì gửi sớm mới là lỗi, gửi trễ vài giây thì không. */
const LATE_MS = 5_000;
/** Hạn chờ gửi xong: phần cố định và phần thêm cho mỗi sự kiện, ngoài tổng lịch retry. */
const SETTLE_BASE_MS = 30_000;
const SETTLE_PER_EVENT_MS = 20;
/** Chỉ in chừng này sai lệch đầu tiên cho dễ đọc. */
const MAX_PRINTED_PROBLEMS = 20;

/** Endpoint đã tạo cho bài này; `path` là đường dẫn ở mock receiver. */
interface TestEndpoint {
  id: string;
  customer: number;
  path: string;
  failing: boolean;
}

/** Sự kiện đã gửi. */
interface SentEvent {
  id: string;
  customer: number;
}

/** Delivery tóm tắt trong `GET /v1/events/{id}`. */
interface DeliverySummary {
  id: string;
  endpoint_id: string;
  status: string;
  attempt_count: number;
}

/** Một attempt trong `GET /v1/deliveries/{id}`. */
interface Attempt {
  started_at: string;
  duration_ms: number;
}

/** Gọi API bằng key của App; mã lỗi thì ném, kèm nội dung lỗi API trả về. */
type CallApi = <T>(method: string, path: string, body?: unknown) => Promise<T>;

/** Danh sách sai lệch tìm được; rỗng là đạt. */
const problems: string[] = [];

/** Ghi một sai lệch nếu `ok` là false. */
function check(ok: boolean, problem: string): void {
  if (!ok) problems.push(problem);
}

/** Đọc biến môi trường bắt buộc; thiếu thì ném lỗi nêu tên biến. */
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** Đổi lịch retry như `2s,4s,6s` ra mili giây; sai dạng thì ném lỗi. */
function parseDelays(text: string): number[] {
  return text.split(',').map((item) => {
    const match = /^(\d+)(ms|s)$/.exec(item.trim());
    if (!match) throw new Error(`invalid RETRY_DELAYS item "${item}"`);
    return Number(match[1]) * (match[2] === 's' ? 1_000 : 1);
  });
}

/** Chờ `ms` mili giây. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Chạy `run` cho mọi phần tử, tối đa `PARALLEL` việc cùng lúc; kết quả giữ đúng thứ tự. */
async function mapParallel<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  // Mọi "người làm" dùng chung một iterator nên mỗi phần tử chỉ được lấy một lần.
  const queue = items.entries();
  const work = async () => {
    for (const [index, item] of queue) results[index] = await run(item);
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  return results;
}

/** Chạy công cụ quản trị của dự án và đọc dòng JSON nó in ra. */
function admin(...args: string[]): Record<string, string> {
  const output = execFileSync(
    process.execPath,
    ['dist/apps/admin/main.js', ...args],
    { encoding: 'utf8' },
  );
  return JSON.parse(output) as Record<string, string>;
}

/** Tạo App mới cùng key, nên các lượt chạy không lẫn dữ liệu của nhau. Không in key ra. */
function createApp(apiUrl: string): { appId: string; call: CallApi } {
  const appId = admin('app', 'create', '--name', 'Acceptance').app_id!;
  const key = admin('key', 'issue', '--app', appId).api_key!;

  const call: CallApi = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await fetch(apiUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${method} ${path}: ${response.status} ${text}`);
    }
    return JSON.parse(text) as T;
  };
  return { appId, call };
}

/**
 * Tạo endpoint của mọi customer và đăng ký secret với mock receiver. Mỗi endpoint có đường dẫn riêng
 * nhờ query `ep`, vì mỗi endpoint một secret (MCK-01).
 */
async function createEndpoints(
  call: CallApi,
  receiverUrl: string,
  appId: string,
): Promise<TestEndpoint[]> {
  const plans = Array.from({ length: CUSTOMERS }, (_, customer) => [
    ...Array.from({ length: OK_ENDPOINTS_PER_CUSTOMER }, (__, n) => ({
      customer,
      path: `/ok?ep=${appId}-${customer}-${n}`,
      failing: false,
    })),
    ...(customer === FAILING_CUSTOMER
      ? [{ customer, path: `/status/500?ep=${appId}`, failing: true }]
      : []),
  ]).flat();

  return mapParallel(plans, async (plan) => {
    const { id, secret } = await call<{ id: string; secret: string }>(
      'POST',
      '/v1/endpoints',
      {
        customer_id: `c${plan.customer}`,
        url: receiverUrl + plan.path,
        event_types: [EVENT_TYPE],
      },
    );
    const registered = await fetch(`${receiverUrl}/_control/secrets`, {
      method: 'PUT',
      body: JSON.stringify({ path: plan.path, secret }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!registered.ok) throw new Error('mock receiver refused a secret');
    return { id, ...plan };
  });
}

/** Gửi `count` sự kiện, chia đều cho các customer, đều tay `EVENTS_PER_SECOND` sự kiện mỗi giây. */
function sendEvents(
  call: CallApi,
  count: number,
  appId: string,
): Promise<SentEvent[]> {
  const numbers = Array.from({ length: count }, (_, n) => n);
  const startedAt = performance.now();
  return mapParallel(numbers, async (n) => {
    // Sự kiện thứ n có giờ gửi định sẵn, nên một request chậm không làm lệch cả dãy phía sau.
    const dueAt = startedAt + (n * 1_000) / EVENTS_PER_SECOND;
    await sleep(Math.max(0, dueAt - performance.now()));
    const customer = n % CUSTOMERS;
    const { id } = await call<{ id: string }>('POST', '/v1/events', {
      customer_id: `c${customer}`,
      type: EVENT_TYPE,
      payload: { n, text: 'đơn hàng 🚚' },
      idempotency_key: `${appId}-${n}`,
    });
    return { id, customer };
  });
}

/** Delivery còn đang chờ hoặc đang gửi. */
function isOpen(delivery: DeliverySummary): boolean {
  return delivery.status === 'pending' || delivery.status === 'in_flight';
}

/**
 * Hỏi API tới khi sự kiện nào cũng đủ delivery và mọi delivery đã kết thúc, hoặc hết `timeoutMs`; trả về
 * delivery của từng sự kiện. Hết hạn mà chưa xong là vi phạm INV-2.
 *
 * Phải đếm đủ số delivery: fan-out chạy sau khi API trả `202`, nên sự kiện chưa được fan-out có 0
 * delivery và trông y như đã xong.
 */
async function waitUntilSettled(
  call: CallApi,
  events: SentEvent[],
  endpoints: TestEndpoint[],
  timeoutMs: number,
): Promise<Map<string, DeliverySummary[]>> {
  /** Sự kiện còn thiếu delivery hoặc còn delivery dang dở. */
  const isUnsettled = ({ id, customer }: SentEvent) => {
    const found = deliveries.get(id)!;
    const expected = endpoints.filter((e) => e.customer === customer).length;
    return found.length < expected || found.some(isOpen);
  };
  const deliveries = new Map<string, DeliverySummary[]>();
  const deadline = performance.now() + timeoutMs;
  let open = events;
  for (;;) {
    await mapParallel(open, async ({ id }) => {
      const event = await call<{ deliveries: DeliverySummary[] }>(
        'GET',
        `/v1/events/${id}`,
      );
      deliveries.set(id, event.deliveries);
    });
    open = open.filter(isUnsettled);
    if (open.length === 0 || performance.now() > deadline) break;
    await sleep(POLL_MS);
  }
  check(open.length === 0, `INV-2: ${open.length} events are not settled`);
  return deliveries;
}

/** INV-1: mỗi sự kiện có đúng một delivery cho mỗi endpoint của customer đó, với kết quả đúng. */
function checkDeliveries(
  events: SentEvent[],
  endpoints: TestEndpoint[],
  deliveries: Map<string, DeliverySummary[]>,
): void {
  for (const event of events) {
    const actual = deliveries
      .get(event.id)!
      .map((delivery) => `${delivery.endpoint_id} ${delivery.status}`);
    const expected = endpoints
      .filter((endpoint) => endpoint.customer === event.customer)
      .map(({ id, failing }) => `${id} ${failing ? 'failed' : 'succeeded'}`);
    check(
      actual.toSorted().join() === expected.toSorted().join(),
      `INV-1: ${event.id} has [${actual.join(', ')}]`,
    );
  }
}

/** INV-3, INV-6: từng endpoint nhận đúng tập sự kiện của mình, không có chữ ký sai. */
function checkReceiver(
  events: SentEvent[],
  endpoints: TestEndpoint[],
  stats: ReceiverStats,
): void {
  for (const { path, customer } of endpoints) {
    const seen = stats[path];
    const bad = seen?.bad_signature ?? 0;
    check(bad === 0, `INV-6: ${bad} bad signatures at ${path}`);

    const received = new Set(Object.keys(seen?.received_at ?? {}));
    const expected = new Set(
      events.filter((e) => e.customer === customer).map((e) => e.id),
    );
    const missing = [...expected].filter((id) => !received.has(id)).length;
    const unexpected = [...received].filter((id) => !expected.has(id)).length;
    check(
      missing === 0 && unexpected === 0,
      `INV-3: ${path} missed ${missing} and got ${unexpected} unexpected events`,
    );
  }
}

/**
 * INV-4, INV-5 và lịch retry, trên mọi delivery của endpoint luôn trả 500: đủ số lần thử, các lần
 * không chồng nhau, khoảng cách đúng lịch. In khoảng cách thật để người đọc tự đánh giá.
 */
async function checkRetries(
  call: CallApi,
  failing: DeliverySummary[],
  delaysMs: number[],
): Promise<void> {
  const gaps = delaysMs.map((): number[] => []);
  await mapParallel(failing, async ({ id }) => {
    const { attempts } = await call<{ attempts: Attempt[] }>(
      'GET',
      `/v1/deliveries/${id}`,
    );
    const expected = delaysMs.length + 1;
    check(
      attempts.length === expected,
      `INV-5: ${id} has ${attempts.length} attempts instead of ${expected}`,
    );
    for (const [index, gap] of gaps.entries()) {
      const [previous, next] = attempts.slice(index, index + 2);
      if (!previous || !next) break;
      const endedAt = Date.parse(previous.started_at) + previous.duration_ms;
      gap.push(Date.parse(next.started_at) - endedAt);
    }
  });

  for (const [index, gap] of gaps.entries()) {
    const delay = delaysMs[index]!;
    const shortest = Math.min(...gap);
    const longest = Math.max(...gap);
    const summary = `retry ${index + 1}: planned ${delay}ms, measured ${shortest}..${longest}ms`;
    console.log(summary);
    check(shortest >= 0, `INV-4: attempts overlap, ${summary}`);
    check(
      shortest >= delay * (1 - JITTER) - EARLY_MS &&
        longest <= delay * (1 + JITTER) + LATE_MS,
      `off schedule: ${summary}`,
    );
  }
}

/** In kết quả và đặt mã thoát. */
function report(): void {
  if (problems.length === 0) {
    console.log('PASS');
    return;
  }
  console.log(`FAIL: ${problems.length} problems`);
  for (const problem of problems.slice(0, MAX_PRINTED_PROBLEMS)) {
    console.log(`  ${problem}`);
  }
  process.exitCode = 1;
}

/** Chạy cả bài theo thứ tự: chuẩn bị, gửi, chờ xong, đối chiếu. */
async function main(): Promise<void> {
  const receiverUrl = requiredEnv('RECEIVER_URL');
  const delaysMs = parseDelays(requiredEnv('RETRY_DELAYS'));
  const eventCount = Number(requiredEnv('EVENTS'));
  // Đủ để mọi customer đều có sự kiện, nếu không phần kiểm retry sẽ rỗng mà vẫn "đạt".
  if (!Number.isInteger(eventCount) || eventCount < CUSTOMERS) {
    throw new Error(`EVENTS must be an integer of at least ${CUSTOMERS}`);
  }

  // 1. App, endpoint, sự kiện
  const { appId, call } = createApp(requiredEnv('API_URL'));
  const endpoints = await createEndpoints(call, receiverUrl, appId);
  const events = await sendEvents(call, eventCount, appId);
  console.log(`sent ${events.length} events to ${endpoints.length} endpoints`);

  // 2. Chờ gửi xong, kể cả các lần thử lại
  const retryMs = delaysMs.reduce((total, delay) => total + delay, 0);
  const deliveries = await waitUntilSettled(
    call,
    events,
    endpoints,
    SETTLE_BASE_MS + 2 * retryMs + eventCount * SETTLE_PER_EVENT_MS,
  );

  // 3. Đối chiếu sổ hai bên. Bên nhận trước: chữ ký sai kéo theo mọi sai lệch khác, nên phải được in
  // ra đầu tiên chứ không bị hệ quả của nó đẩy khỏi phần in.
  const stats = await fetch(`${receiverUrl}/_control/stats`, {
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  checkReceiver(events, endpoints, (await stats.json()) as ReceiverStats);
  checkDeliveries(events, endpoints, deliveries);
  const failingIds = new Set(
    endpoints.filter(({ failing }) => failing).map(({ id }) => id),
  );
  const all = [...deliveries.values()].flat();
  await checkRetries(
    call,
    all.filter((delivery) => failingIds.has(delivery.endpoint_id)),
    delaysMs,
  );
  console.log(`checked ${all.length} deliveries`);
  report();
}

await main();
