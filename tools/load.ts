import http from 'node:http';
import {
  type Completion,
  CUSTOMERS,
  EVENT_TYPE,
  type LoadTarget,
  MAX_SOCKETS,
  sendOnSchedule,
} from './load-generator.ts';
import {
  judge,
  percentile,
  type StepResult,
  tableHeader,
  tableRow,
  TARGET_EVENTS_PER_SECOND,
} from './load-report.ts';
import { drain, measureReceiverBusy, readProgress } from './load-receivers.ts';
import {
  createApp,
  mapParallel,
  registerEndpoint,
  requiredEnv,
} from './system-client.ts';

/**
 * Công cụ đo tải (spec 12, L1 và L2): bắn sự kiện theo từng mức tốc độ tăng dần, dừng ở mức đầu tiên hệ thống
 * không giữ được, rồi in bảng. Chạy bằng `pnpm load`, trên một bản hệ thống riêng.
 *
 * - Bắn theo lịch cố định, xem `load-generator.ts`.
 * - Webhook tới lúc nào thì đọc trong sổ của mock receiver, như một người nhận thật.
 * - Mã thoát 1 khi mất webhook, sai chữ ký, hoặc phép đo không hợp lệ. Chỉ chậm thì vẫn là 0.
 */

/** Mỗi mức bắn trước chừng này rồi mới tính, để kết nối kịp mở và hàng đợi vào nhịp. */
const WARM_UP_MS = 5_000;
/**
 * Lượt chạy nháp trước mức đầu tiên, không in ra. Hệ thống vừa bật chạy chậm hơn hẳn: ở 500 sự kiện/giây p99 là
 * 2,1 giây, lúc đã nóng máy là 0,9–1,0 giây.
 */
const REHEARSAL_SECONDS = 10;
/** Bắt đầu lịch sau chừng này, để request đầu tiên không bị trễ. */
const LEAD_MS = 500;
/** Giới hạn của `POST /v1/events/batch` (API-22). */
const MAX_BATCH = 100;
/** Số endpoint tối đa mỗi customer (API-30). */
const MAX_ENDPOINTS = 20;

/** Đọc biến môi trường là số nguyên trong khoảng cho phép; sai thì ném lỗi nêu tên biến. */
function integerEnv(name: string, min: number, max: number): number {
  return parseInteger(name, requiredEnv(name), min, max);
}

/** Đổi `text` ra số nguyên trong khoảng `min`..`max`; sai thì ném lỗi nêu `name`. */
function parseInteger(
  name: string,
  text: string,
  min: number,
  max: number,
): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** Tạo App và endpoint, chia endpoint đều cho các mock receiver. */
async function prepareTarget(): Promise<LoadTarget> {
  const apiUrl = requiredEnv('API_URL');
  const receiverUrls = requiredEnv('RECEIVER_URLS').split(',');
  const endpoints = integerEnv('ENDPOINTS', 0, MAX_ENDPOINTS);
  const batch = integerEnv('BATCH', 1, MAX_BATCH);
  const app = createApp(apiUrl, 'Load');

  const plans = Array.from({ length: CUSTOMERS * endpoints }, (_, n) => ({
    customerId: `c${n % CUSTOMERS}`,
    receiverUrl: receiverUrls[n % receiverUrls.length]!,
    path: `/ok?ep=${app.appId}-${n}`,
    eventType: EVENT_TYPE,
  }));
  await mapParallel(plans, (plan) => registerEndpoint(app.call, plan));
  return {
    app,
    apiUrl,
    receiverUrls,
    paths: plans.map(({ path }) => path),
    batch,
    endpoints,
    agent: new http.Agent({ keepAlive: true, maxSockets: MAX_SOCKETS }),
  };
}

/** Chạy một mức tải từ đầu tới lúc xả hết việc, trả về số đo. */
async function runStep(
  target: LoadTarget,
  rate: number,
  seconds: number,
): Promise<StepResult> {
  // 1. Bắn theo lịch, cùng lúc đo độ bận của mock receiver
  const { received: receivedBefore } = await readProgress(target);
  const startAt = Date.now() + LEAD_MS;
  const measureFrom = startAt + WARM_UP_MS;
  const endAt = measureFrom + seconds * 1_000;
  const schedule = { rate, startAt, measureFrom, endAt };
  const [log, receiverBusy] = await Promise.all([
    sendOnSchedule(target, schedule),
    measureReceiverBusy(target, schedule),
  ]);
  // 2. Chờ xả hết, đọc sổ bên nhận
  const { arrivals, ...delivery } = await drain(target, log, receivedBefore);

  // 3. Rút số: phần làm nóng không tính vào độ trễ; việc xong sau `endAt` là việc tồn
  const work = target.endpoints > 0 ? arrivals : log.answers;
  const latencies = latenciesOf(work, measureFrom);
  const workPerSecond = rate * Math.max(1, target.endpoints);
  const backlog = weightBetween(work, endAt, Infinity) + delivery.missing;
  return {
    rate,
    acceptedPerSecond: weightBetween(log.answers, measureFrom, endAt) / seconds,
    deliveredPerSecond: weightBetween(arrivals, measureFrom, endAt) / seconds,
    apiP99Ms: percentile(latenciesOf(log.answers, measureFrom), 0.99),
    p50Ms: percentile(latencies, 0.5),
    p99Ms: percentile(latencies, 0.99),
    backlogSeconds: backlog / workPerSecond,
    requests: log.requests,
    lateRequests: log.lateRequests,
    receiverBusy,
    refused: log.refused,
    ...delivery,
  };
}

/** Độ trễ (mili giây) của các việc lẽ ra bắt đầu từ `from` trở đi. */
function latenciesOf(work: Completion[], from: number): number[] {
  return work
    .filter(({ dueAt }) => dueAt >= from)
    .map(({ dueAt, doneAt }) => doneAt - dueAt);
}

/** Tổng đơn vị của các việc xong trong khoảng [`from`, `to`). */
function weightBetween(work: Completion[], from: number, to: number): number {
  return work
    .filter(({ doneAt }) => doneAt >= from && doneAt < to)
    .reduce((total, { weight }) => total + weight, 0);
}

/** Chạy lần lượt các mức, in bảng, đặt mã thoát. */
async function main(): Promise<void> {
  const rates = requiredEnv('RATES')
    .split(',')
    .map((text) => parseInteger('RATES', text, 1, 1_000_000));
  const seconds = integerEnv('SECONDS', 1, 3_600);
  const target = await prepareTarget();
  console.log(
    `mỗi request ${target.batch} sự kiện, mỗi sự kiện ${target.endpoints} endpoint, ` +
      `mỗi mức ${seconds} giây sau ${WARM_UP_MS / 1_000} giây làm nóng`,
  );
  const rehearsal = judge(
    await runStep(target, Math.min(...rates), REHEARSAL_SECONDS),
  );
  if (rehearsal.verdict === 'broken') {
    throw new Error(`lượt chạy nháp đã hỏng: ${rehearsal.reasons.join('; ')}`);
  }
  console.log(tableHeader());

  const held: number[] = [];
  /** Mức thấp nhất không giữ được. Mức cao hơn nó thì khỏi thử; đo lại đúng mức đó thì vẫn chạy. */
  let ceiling = Infinity;
  for (const rate of rates) {
    if (rate > ceiling) break;
    const step = await runStep(target, rate, seconds);
    console.log(tableRow(step));
    const { verdict } = judge(step);
    if (verdict === 'broken' || verdict === 'invalid') {
      process.exitCode = 1;
      break;
    }
    if (verdict === 'held') held.push(rate);
    else ceiling = rate;
  }
  // Một mức đo nhiều lần mà có lần không đạt thì không tính là giữ được.
  const highest = Math.max(0, ...held.filter((rate) => rate < ceiling));
  if (process.exitCode === 1) {
    // Chưa biết hệ thống chịu được bao nhiêu, nên không được in ra một "mức cao nhất".
    console.log(`Dừng, chưa kết luận được. Đã giữ được tới ${highest}/giây.`);
  } else {
    const reached = highest >= TARGET_EVENTS_PER_SECOND ? 'ĐẠT' : 'CHƯA ĐẠT';
    // Nhận được mà chưa gửi thì chưa phải là mục tiêu của dự án.
    const goal =
      target.endpoints > 0
        ? `Mục tiêu ${TARGET_EVENTS_PER_SECOND}: ${reached}`
        : 'Chỉ tính phần nhận, chưa gửi webhook nào';
    console.log(`Mức cao nhất giữ được: ${highest} sự kiện/giây. ${goal}`);
  }
  target.agent.destroy();
}

await main();
