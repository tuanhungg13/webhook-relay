import type { Id } from '../../../core/id.js';
import type {
  AttemptErrorLabel,
  DeliveryFailedReason,
} from '../domain/delivery.js';
import type { DeliveryDecision } from '../domain/retry-policy.js';
import type { TransactionStep } from '../../../platform/transaction.js';

/** Port lưu trữ delivery của worker (hiện thực: `PostgresDeliveryStore`). */
export interface DeliveryStore {
  /**
   * Giành quyền tối đa `limit` delivery: `pending` đã đến hạn (sớm tối đa 1 giây) và `in_flight`
   * đã quá lease (worker cũ chết); delivery hết lease chiếm tối đa
   * `maxExpiredInBatch(limit)` chỗ. Mỗi delivery nhận `lease_until = leaseUntil` và mã giữ quyền mới.
   */
  claimDue(input: ClaimDueInput): Promise<ClaimedDelivery[]>;
  /** Kết thúc delivery `failed` vì endpoint đã xóa / bị vô hiệu hóa; không ghi attempt. */
  failForEndpoint(
    claim: ClaimedDelivery,
    input: FailForEndpointInput,
  ): Promise<GuardedWriteResult>;
  /**
   * Ghi attempt (số thứ tự tiếp nối lịch sử, WRK-08), cập nhật delivery theo `decision`, tăng
   * `attempt_count`, rồi chạy `onRecorded`, tất cả trong một transaction. Mất quyền thì không ghi
   * gì và không chạy `onRecorded`; `onRecorded` ném lỗi thì hủy hết và ném tiếp lỗi đó.
   */
  recordAttempt(
    claim: ClaimedDelivery,
    input: RecordAttemptInput,
    onRecorded: TransactionStep,
  ): Promise<GuardedWriteResult>;
}

/** Đầu vào của `claimDue`. */
export interface ClaimDueInput {
  now: Date;
  /** Hạn giữ quyền: quá mốc này mà chưa ghi kết quả thì worker khác được giành lại. */
  leaseUntil: Date;
  limit: number;
}

/** Một delivery mà worker vừa giành quyền gửi (spec 07 bước 1). */
export interface ClaimedDelivery {
  id: Id<'delivery'>;
  eventId: Id<'event'>;
  endpointId: Id<'endpoint'>;
  /** Mã giữ quyền: thao tác ghi sau đó mà sai mã này thì bị từ chối (WRK-09). */
  leaseToken: string;
  /** Số attempt TRƯỚC lần gửi này, trong chu kỳ hiện tại; lần đầu và lần đầu sau replay là 0. */
  previousAttempts: number;
}

/** Đầu vào của `failForEndpoint`. */
export interface FailForEndpointInput {
  reason: EndpointGoneReason;
  now: Date;
}

/** Lý do kết thúc delivery khi endpoint không còn nhận được (spec 07 bước 2). */
export type EndpointGoneReason = Extract<
  DeliveryFailedReason,
  'endpoint_deleted' | 'endpoint_disabled'
>;

/** Đầu vào của `recordAttempt`. */
export interface RecordAttemptInput {
  attempt: NewAttempt;
  /** Trạng thái tiếp theo của delivery sau lần gửi này. */
  decision: DeliveryDecision;
  /** Nhãn lỗi ghi vào `last_error`, vd `http 500`; null thì xóa lỗi cũ (gửi thành công). */
  lastError: string | null;
  now: Date;
}

/**
 * Một attempt cần ghi. Có đúng một trong hai: `httpStatus` (đích đã trả lời) hoặc `error`
 * (không có phản hồi HTTP), khớp CHECK `attempts_http_status_xor_error` của schema. Số thứ tự do
 * store tự đánh.
 */
export interface NewAttempt {
  id: Id<'attempt'>;
  startedAt: Date;
  durationMs: number;
  httpStatus: number | null;
  /** Phần đầu phản hồi của người nhận, tối đa 1 KiB. */
  responseSnippet: string | null;
  error: AttemptErrorLabel | null;
}

/**
 * Kết quả của một lần ghi có điều kiện mã giữ quyền: `done`, hoặc `lease_lost` khi delivery
 * không còn `in_flight` với đúng mã của mình (worker khác đã giành lại, WRK-09).
 */
export type GuardedWriteResult = 'done' | 'lease_lost';
