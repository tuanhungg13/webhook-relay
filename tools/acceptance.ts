import type { ReceiverStats } from './mock-receiver.ts';
import {
  type CallApi,
  createApp,
  HTTP_TIMEOUT_MS,
  mapParallel,
  registerEndpoint,
  requiredEnv,
  sleep,
} from './system-client.ts';

/**
 * Bài nghiệm thu (spec 12, Checker; tiêu chí hoàn thành giai đoạn 1 ở spec 14).
 *
 * Đứng ngoài hệ thống như một App thật: tạo endpoint, gửi sự kiện, chờ gửi xong rồi đối chiếu sổ của
 * API với sổ của mock receiver. Chỉ đọc qua HTTP, không đọc thẳng database. In `PASS` hoặc `FAIL`
 * kèm từng sai lệch; có sai lệch thì thoát mã 1 để CI đỏ (CHK-01).
 *
 * Chạy bằng `pnpm acceptance`. Node chạy thẳng file này nên import file khác trong `tools/` phải ghi đuôi `.ts`.
 */

/** Số customer; sự kiện chia đều cho họ. */
const CUSTOMERS = 10;
/** Mỗi customer có chừng này endpoint luôn trả 200. */
const OK_ENDPOINTS_PER_CUSTOMER = 2;
/** Customer có thêm một endpoint luôn trả 500, để kiểm lịch retry. */
const FAILING_CUSTOMER = 0;
/**
 * Tốc độ gửi sự kiện. Dồn hết một lúc thì hàng đợi dài ra và lần thử lại phải xếp hàng, nên bài kiểm
 * sẽ đo sức tải thay vì đo lịch retry. Mức này bằng khoảng một nửa sức của hai worker trên máy dev.
 */
const EVENTS_PER_SECOND = 200;
/** Loại sự kiện dùng cho cả bài. */
const EVENT_TYPE = 'order.created';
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

/** Danh sách sai lệch tìm được; rỗng là đạt. */
const problems: string[] = [];

/** Ghi một sai lệch nếu `ok` là false. */
function check(ok: boolean, problem: string): void {
  if (!ok) problems.push(problem);
}

/** Đổi lịch retry như `2s,4s,6s` ra mili giây; sai dạng thì ném lỗi. */
function parseDelays(text: string): number[] {
  return text.split(',').map((item) => {
    const match = /^(\d+)(ms|s)$/.exec(item.trim());
    if (!match) throw new Error(`invalid RETRY_DELAYS item "${item}"`);
    return Number(match[1]) * (match[2] === 's' ? 1_000 : 1);
  });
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
    const id = await registerEndpoint(call, {
      customerId: `c${plan.customer}`,
      receiverUrl,
      path: plan.path,
      eventType: EVENT_TYPE,
    });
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
  const { appId, call } = createApp(requiredEnv('API_URL'), 'Acceptance');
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
