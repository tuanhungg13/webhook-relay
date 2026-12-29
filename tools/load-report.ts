/**
 * Phần tính toán thuần của công cụ đo tải (`tools/load.ts`): từ số đo của một mức tải rút ra kết luận và dòng
 * in ra. Tách riêng để test được mà không cần dựng cả hệ thống.
 */

/** Mục tiêu của dự án, sự kiện/giây (spec 01). */
export const TARGET_EVENTS_PER_SECOND = 5_000;
/** 99% webhook phải tới nơi trong chừng này (spec 01). */
const MAX_P99_MS = 2_000;
/** Việc tồn lúc ngừng gửi, tính bằng số giây tải. Nhiều hơn là hệ thống đang tụt dần lại phía sau. */
const MAX_BACKLOG_SECONDS = 1;
/** Quá chừng này phần request bị gửi trễ lịch thì máy tạo tải đã nghẽn, số đo không nói về hệ thống. */
const MAX_LATE_SHARE = 0.01;
/** Mock receiver bận hơn chừng này thì chính nó làm webhook chậm và gây `timeout` giả. */
const MAX_RECEIVER_BUSY = 0.9;

/** Số đo của một mức tải. Mọi thời gian tính từ lúc request LẼ RA phải được gửi theo lịch. */
export interface StepResult {
  /** Tốc độ đặt ra, sự kiện/giây. */
  rate: number;
  acceptedPerSecond: number;
  /** Webhook tới nơi mỗi giây, trong lúc còn đang gửi. */
  deliveredPerSecond: number;
  apiP99Ms: number;
  /** Từ lúc gửi sự kiện tới lúc webhook tới nơi; không có endpoint thì tới lúc API trả lời. */
  p50Ms: number;
  p99Ms: number;
  backlogSeconds: number;
  requests: number;
  /** Request bị gửi trễ so với lịch vì máy tạo tải không kịp. */
  lateRequests: number;
  /** Mock receiver bận nhất, từ 0 tới 1. */
  receiverBusy: number;
  /** Số request hoặc sự kiện không được nhận, theo mã HTTP hoặc tên lỗi. */
  refused: Record<string, number>;
  /** Webhook của sự kiện đã được nhận mà chưa tới nơi khi hết thời gian chờ. */
  missing: number;
  /** Lúc hết thời gian chờ, webhook có còn đang tới không. Còn thì là chậm, không phải mất. */
  stillDelivering: boolean;
  badSignatures: number;
}

/**
 * Kết luận của một mức tải:
 * - `held`: giữ được;
 * - `overloaded`: hệ thống chạy đúng nhưng không theo kịp;
 * - `invalid`: công cụ đo tự nghẽn, số không dùng được;
 * - `broken`: mất webhook hoặc sai chữ ký.
 */
export type Verdict = 'held' | 'overloaded' | 'invalid' | 'broken';

/**
 * Kết luận một mức tải, kèm mọi lý do. Xét từ nặng tới nhẹ: mất webhook là lỗi dù phép đo có hỏng hay không;
 * phép đo hỏng thì không được đổ cho hệ thống chậm.
 */
export function judge(step: StepResult): {
  verdict: Verdict;
  reasons: string[];
} {
  const broken = brokenReasons(step);
  if (broken.length > 0) return { verdict: 'broken', reasons: broken };
  const invalid = invalidReasons(step);
  if (invalid.length > 0) return { verdict: 'invalid', reasons: invalid };
  const overloaded = overloadedReasons(step);
  if (overloaded.length > 0) {
    return { verdict: 'overloaded', reasons: overloaded };
  }
  return { verdict: 'held', reasons: [] };
}

/** Hệ thống làm sai: đã trả `202` mà webhook không tới, hoặc tới với chữ ký sai. */
function brokenReasons(step: StepResult): string[] {
  const reasons: string[] = [];
  if (step.missing > 0 && !step.stillDelivering) {
    reasons.push(`mất ${step.missing} webhook`);
  }
  if (step.badSignatures > 0) {
    reasons.push(`${step.badSignatures} chữ ký sai`);
  }
  return reasons;
}

/** Công cụ đo tự nghẽn. */
function invalidReasons(step: StepResult): string[] {
  const reasons: string[] = [];
  if (step.lateRequests > step.requests * MAX_LATE_SHARE) {
    reasons.push(
      `máy tạo tải trễ lịch ${step.lateRequests}/${step.requests} request`,
    );
  }
  if (step.receiverBusy > MAX_RECEIVER_BUSY) {
    reasons.push(`mock receiver bận ${Math.round(step.receiverBusy * 100)}%`);
  }
  return reasons;
}

/** Hệ thống không theo kịp tốc độ đặt ra. */
function overloadedReasons(step: StepResult): string[] {
  const reasons: string[] = [];
  const refused = Object.entries(step.refused);
  if (refused.length > 0) {
    const list = refused.map(([name, count]) => `${name} × ${count}`);
    reasons.push(`bị từ chối: ${list.join(', ')}`);
  }
  // Viết ngược để `NaN` (không có mẫu nào) cũng tính là không đạt.
  if (!(step.p99Ms <= MAX_P99_MS)) {
    reasons.push(`p99 quá ${MAX_P99_MS / 1_000} giây`);
  }
  if (!(step.backlogSeconds <= MAX_BACKLOG_SECONDS)) {
    reasons.push(`tồn ${step.backlogSeconds.toFixed(1)} giây việc`);
  }
  if (step.missing > 0) {
    reasons.push(`hết giờ chờ mà còn ${step.missing} webhook đang gửi`);
  }
  return reasons;
}

/**
 * Giá trị nhỏ nhất mà ít nhất `share` phần mẫu không vượt quá (vd `0.99` là p99). Không có mẫu thì `NaN`,
 * không phải 0: "chưa đo được" mà in ra 0 thì trông như rất nhanh.
 */
export function percentile(values: readonly number[], share: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? NaN;
}

/** Cột của bảng kết quả: tiêu đề, độ rộng, cách lấy giá trị. */
const COLUMNS: {
  title: string;
  width: number;
  value: (step: StepResult) => string;
}[] = [
  { title: 'đặt/s', width: 7, value: (s) => String(s.rate) },
  { title: 'nhận/s', width: 8, value: (s) => s.acceptedPerSecond.toFixed(0) },
  { title: 'gửi/s', width: 8, value: (s) => s.deliveredPerSecond.toFixed(0) },
  { title: 'api p99', width: 10, value: (s) => milliseconds(s.apiP99Ms) },
  { title: 'p50', width: 10, value: (s) => milliseconds(s.p50Ms) },
  { title: 'p99', width: 10, value: (s) => milliseconds(s.p99Ms) },
  { title: 'tồn', width: 8, value: (s) => `${s.backlogSeconds.toFixed(1)}s` },
  { title: 'receiver', width: 10, value: (s) => percent(s.receiverBusy) },
];

/** Chữ in ra cho từng kết luận. */
const VERDICT_TEXT: Record<Verdict, string> = {
  held: 'giữ được',
  overloaded: 'KHÔNG giữ được',
  invalid: 'KHÔNG HỢP LỆ',
  broken: 'FAIL',
};

/** Dòng tiêu đề của bảng kết quả. */
export function tableHeader(): string {
  const titles = COLUMNS.map(({ title, width }) => title.padStart(width));
  return `${titles.join('')}  kết luận`;
}

/** Một dòng kết quả, kèm lý do nếu không giữ được. */
export function tableRow(step: StepResult): string {
  const cells = COLUMNS.map(({ value, width }) => value(step).padStart(width));
  const { verdict, reasons } = judge(step);
  const detail = reasons.length > 0 ? ` (${reasons.join('; ')})` : '';
  return `${cells.join('')}  ${VERDICT_TEXT[verdict]}${detail}`;
}

/** In mili giây, vd `1.234 ms` thành `1234ms`; chưa đo được thì gạch ngang. */
function milliseconds(value: number): string {
  return Number.isNaN(value) ? '-' : `${Math.round(value)}ms`;
}

/** Đổi 0..1 thành phần trăm. */
function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}
