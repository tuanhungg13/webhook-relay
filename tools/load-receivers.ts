import {
  type Completion,
  type LoadTarget,
  REQUEST_TIMEOUT_MS,
  type Schedule,
  type SendLog,
} from './load-generator.ts';
import type { ReceiverProgress, ReceiverStats } from './mock-receiver.ts';
import { sleep } from './system-client.ts';

/**
 * Phần bên nhận của `tools/load.ts`: đọc sổ của các mock receiver để biết webhook nào tới lúc nào, còn thiếu bao
 * nhiêu, và chính receiver có đang nghẽn không.
 */

/** Nghỉ giữa hai lần hỏi tiến độ. */
const POLL_MS = 1_000;
/**
 * Không có thêm webhook nào trong chừng này thì coi số còn thiếu là mất. Phải dài hơn `LEASE_DURATION` (30
 * giây): việc của một `worker` chết chỉ được làm lại sau khi hết lease.
 */
const STALLED_MS = 45_000;
/** Chờ xả hết việc tồn tối đa chừng này mỗi mức. */
const MAX_DRAIN_MS = 180_000;

/** Chờ tới giờ `at`; qua rồi thì thôi. */
function sleepUntil(at: number): Promise<void> {
  return sleep(Math.max(0, at - Date.now()));
}

/** Đọc một đường dẫn điều khiển của mọi mock receiver; cái nào không trả lời thì ném lỗi nêu tên nó. */
function readReceivers<T>(target: LoadTarget, path: string): Promise<T[]> {
  return Promise.all(
    target.receiverUrls.map(async (url) => {
      try {
        const response = await fetch(url + path, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        return (await response.json()) as T;
      } catch (error) {
        throw new Error(`${url} did not answer`, { cause: error });
      }
    }),
  );
}

/** Tiến độ gộp của mọi mock receiver: tổng số đã nhận, và độ bận của cái bận nhất. */
export async function readProgress(
  target: LoadTarget,
): Promise<ReceiverProgress> {
  const all = await readReceivers<ReceiverProgress>(
    target,
    '/_control/progress',
  );
  return {
    received: all.reduce((total, { received }) => total + received, 0),
    busy: Math.max(...all.map(({ busy }) => busy)),
  };
}

/**
 * Độ bận trung bình của mock receiver bận nhất trong phần được tính của lịch. Không trả lời nổi cả câu hỏi này
 * thì coi như bận hết sức (1), để phép đo bị kết luận là không hợp lệ.
 */
export async function measureReceiverBusy(
  target: LoadTarget,
  schedule: Schedule,
): Promise<number> {
  try {
    await sleepUntil(schedule.measureFrom);
    await readProgress(target); // Mỗi lần hỏi đặt lại mốc đo.
    await sleepUntil(schedule.endAt);
    return (await readProgress(target)).busy;
  } catch {
    return 1;
  }
}

/** Webhook đã tới của các sự kiện trong `log`, và số chữ ký sai. */
async function readArrivals(
  target: LoadTarget,
  log: SendLog,
): Promise<{ arrivals: Completion[]; badSignatures: number }> {
  const stats = Object.assign(
    {},
    ...(await readReceivers<ReceiverStats>(target, '/_control/stats')),
  ) as ReceiverStats;
  const arrivals: Completion[] = [];
  let badSignatures = 0;
  for (const path of target.paths) {
    const seen = stats[path];
    badSignatures += seen?.bad_signature ?? 0;
    for (const [id, times] of Object.entries(seen?.received_at ?? {})) {
      const dueAt = log.dueAt.get(id);
      // Sự kiện của mức trước, hoặc request đã quá hạn ở phía gửi mà `api` vẫn nhận.
      if (dueAt === undefined) continue;
      arrivals.push({ dueAt, doneAt: Date.parse(times[0]!), weight: 1 });
    }
  }
  return { arrivals, badSignatures };
}

/**
 * Chờ tới khi các mock receiver nhận đủ `expected` webhook. Trả về số đã nhận và vì sao thôi chờ: `complete`;
 * `stalled` là lâu rồi không có thêm webhook nào; `timeout` là quá `deadline` mà vẫn đang tới.
 */
async function waitForReceived(
  target: LoadTarget,
  expected: number,
  deadline: number,
): Promise<{
  received: number;
  outcome: 'complete' | 'stalled' | 'timeout';
}> {
  let received = 0;
  let changedAt = Date.now();
  for (;;) {
    // Receiver bận quá không trả lời thì chưa biết gì thêm: không được coi là "không còn webhook nào tới".
    const progress = await readProgress(target).catch(() => null);
    if (progress === null || progress.received !== received) {
      changedAt = Date.now();
    }
    received = progress?.received ?? received;
    if (received >= expected) return { received, outcome: 'complete' };
    if (Date.now() - changedAt > STALLED_MS) {
      return { received, outcome: 'stalled' };
    }
    if (Date.now() > deadline) return { received, outcome: 'timeout' };
    await sleep(POLL_MS);
  }
}

/**
 * Chờ webhook của mọi sự kiện đã được nhận tới nơi, hoặc tới khi biết là không tới nữa. `receivedBefore` là số
 * các mock receiver đã nhận trước khi mức này bắt đầu.
 */
export async function drain(
  target: LoadTarget,
  log: SendLog,
  receivedBefore: number,
) {
  const deadline = Date.now() + MAX_DRAIN_MS;
  const total = log.dueAt.size * target.endpoints;
  let expected = receivedBefore + total;
  for (;;) {
    const wait = await waitForReceived(target, expected, deadline);
    const { arrivals, badSignatures } = await readArrivals(target, log);
    const missing = total - arrivals.length;
    if (missing === 0 || wait.outcome !== 'complete') {
      const stillDelivering = wait.outcome === 'timeout';
      return { arrivals, badSignatures, missing, stillDelivering };
    }
    // Đủ số mà vẫn thiếu: trong số vừa tới có webhook của request đã quá hạn ở phía gửi. Chờ tiếp.
    expected = wait.received + missing;
  }
}
