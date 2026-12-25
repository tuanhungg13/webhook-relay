import { setTimeout as sleep } from 'node:timers/promises';
import { newId } from '../../../core/id.js';
import {
  type DeliveryDecision,
  decideAfterAttempt,
} from '../domain/retry-policy.js';
import {
  serializeWebhookBody,
  signingSecrets,
  signWebhook,
} from '../domain/webhook-signature.js';
import type { Clock } from '../../../platform/clock.js';
import { errorFields, type Logger } from '../../../platform/logger.js';
import type {
  ActiveEndpointTarget,
  EndpointHealth,
  EndpointTarget,
  EndpointTargetReader,
} from '../../endpoints/contract/endpoints.contract.js';
import type {
  EventContent,
  EventContentReader,
} from '../../ingestion/contract/ingestion.contract.js';
import type {
  ClaimedDelivery,
  DeliveryStore,
  EndpointGoneReason,
  GuardedWriteResult,
  NewAttempt,
  RecordAttemptInput,
} from '../ports/delivery-store.port.js';
import type {
  SendOutcome,
  WebhookSender,
} from '../ports/webhook-sender.port.js';

/** Chờ trước lần ghi kết quả thứ 2 và thứ 3 khi DB lỗi tạm thời (quyết định #20 của lát 6). */
const RECORD_RETRY_DELAYS_MS = [200, 400];

/** Lý do kết thúc delivery ứng với từng trạng thái không gửi được nữa của endpoint. */
const GONE_REASONS = {
  deleted: 'endpoint_deleted',
  disabled: 'endpoint_disabled',
} as const satisfies Record<
  Exclude<EndpointTarget['status'], 'active'>,
  EndpointGoneReason
>;

/**
 * Kết quả xử lý một delivery, để vòng lặp log: đã gửi (kèm `attempt_count` sau lần này,
 * outcome và quyết định), endpoint đã xóa/tắt, hoặc mất quyền giữa chừng. `attemptCount` khác
 * `attempt_number` trong DB sau một lần replay (WRK-08) nên đặt tên đúng là "count".
 */
export type DeliverResult =
  | {
      status: 'sent';
      /** ĐÃ tính cả lần vừa gửi; khác `ClaimedDelivery.previousAttempts`. */
      attemptCount: number;
      outcome: SendOutcome;
      decision: DeliveryDecision;
    }
  | {
      status: 'endpoint_gone';
      reason: EndpointGoneReason;
    }
  | { status: 'lease_lost' };

/**
 * Thứ `Deliver` cần để làm việc. `events` và `endpoints` là contract của module khác: use case hỏi
 * qua đó chứ không đọc bảng của họ (ARCH-16).
 */
export interface DeliverDeps {
  store: DeliveryStore;
  events: EventContentReader;
  endpoints: EndpointTargetReader & EndpointHealth;
  sender: WebhookSender;
  clock: Clock;
}

/**
 * Tùy chọn của `Deliver`: `User-Agent`, lịch retry, logger để báo lần ghi kết quả bị lỗi;
 * `random` (mặc định `Math.random`) chỉ để test cố định jitter.
 */
export interface DeliverOptions {
  userAgent: string;
  retryDelaysMs: readonly number[];
  logger: Pick<Logger, 'warn'>;
  random?: () => number;
}

/**
 * Use case: xử lý một delivery worker đã giành quyền (spec 07, bước 2, 4, 5).
 *
 * Các thao tác DB (nạp, rồi ghi kết quả) tách rời, không giữ kết nối khi gửi HTTP (WRK-12).
 * Không ném lỗi với kết quả bình thường; chỉ ném lỗi lạ (dữ liệu hỏng, secret sai dạng, DB lỗi
 * kéo dài) để vòng lặp log `error` và delivery được lấy lại sau khi hết lease (WRK-11).
 */
export class Deliver {
  constructor(
    private readonly deps: DeliverDeps,
    private readonly options: DeliverOptions,
  ) {}

  /** Nạp → (endpoint xóa/tắt thì kết thúc) → ký, gửi → ghi attempt và trạng thái mới. */
  async execute(claim: ClaimedDelivery): Promise<DeliverResult> {
    const { store, events, endpoints, sender, clock } = this.deps;
    // 1. Nạp endpoint HIỆN TẠI (WRK-06); còn hoạt động mới nạp payload của sự kiện
    const endpoint = await endpoints.findTarget(claim.endpointId);
    if (!endpoint) throw new Error(`delivery ${claim.id} has no endpoint`);
    if (endpoint.status !== 'active') {
      const reason = GONE_REASONS[endpoint.status];
      const written = await store.failForEndpoint(claim, {
        reason,
        now: clock.now(),
      });
      return written === 'done'
        ? { status: 'endpoint_gone', reason }
        : { status: 'lease_lost' };
    }
    const event = await events.findContent(claim.eventId);
    if (!event) throw new Error(`delivery ${claim.id} has no event`);
    // 2. Ký ngay trước khi gửi rồi gửi; đo thời lượng bằng đồng hồ đơn điệu
    const sentAt = clock.now();
    const startedMs = performance.now();
    const outcome = await sender.send(
      this.buildRequest(event, endpoint, sentAt),
    );
    const durationMs = Math.round(performance.now() - startedMs);
    // 3. Quyết định trạng thái mới rồi ghi kết quả có điều kiện mã giữ quyền
    const attemptCount = claim.previousAttempts + 1;
    const now = clock.now();
    const decision = decideAfterAttempt({
      succeeded: outcome.status === 'ok',
      attemptCount,
      now,
      retryDelaysMs: this.options.retryDelaysMs,
      random: this.options.random ?? Math.random,
    });
    const written = await this.recordWithRetry(claim, {
      attempt: toAttempt(outcome, sentAt, durationMs),
      decision,
      lastError: errorLabel(outcome),
      now,
    });
    if (written === 'lease_lost') return { status: 'lease_lost' };
    return { status: 'sent', attemptCount, outcome, decision };
  }

  /**
   * Dựng request: body serialize một lần, ký đúng các byte đó (SIG-01) bằng secret hiện tại và
   * secret cũ còn hạn (SEC-22); `webhook-id` là ID sự kiện.
   */
  private buildRequest(
    event: EventContent,
    endpoint: ActiveEndpointTarget,
    sentAt: Date,
  ) {
    const body = serializeWebhookBody(event);
    const signature = signWebhook({
      webhookId: event.id,
      sentAt,
      body,
      secrets: signingSecrets(endpoint, sentAt),
    });
    return {
      url: endpoint.url,
      body,
      headers: {
        ...signature,
        'content-type': 'application/json',
        'user-agent': this.options.userAgent,
      },
    };
  }

  /**
   * Ghi kết quả, thử lại tối đa 3 lần khi store ném lỗi (DB lỗi tạm thời), để không phải gửi
   * lại HTTP chỉ vì DB chậm một lúc. Mỗi lần lỗi được log `warn`; lần cuối vẫn lỗi thì ném ra
   * cho vòng lặp log `error`. Lỗi không tạm thời (vd vi phạm CHECK) cũng bị thử lại: vô hại, chỉ
   * tốn thêm 600ms trước khi ném. `lease_lost` là kết quả, không thử lại. Lần thử lại sau một
   * COMMIT đã thành công mà mất phản hồi sẽ gặp `lease_lost`: dữ liệu vẫn đúng, và log `warn`
   * ngay trước đó cho biết vì sao.
   */
  private async recordWithRetry(
    claim: ClaimedDelivery,
    input: RecordAttemptInput,
  ): Promise<GuardedWriteResult> {
    for (const [index, delayMs] of RECORD_RETRY_DELAYS_MS.entries()) {
      try {
        return await this.recordOnce(claim, input);
      } catch (error) {
        this.options.logger.warn(
          { delivery_id: claim.id, try: index + 1, error: errorFields(error) },
          'recording attempt failed, retrying',
        );
        await sleep(delayMs);
      }
    }
    return this.recordOnce(claim, input);
  }

  /**
   * Ghi attempt, trạng thái delivery và báo kết quả cho endpoint (`first_failure_at`, RTY-10) trong
   * cùng một transaction: không bao giờ có attempt đã ghi mà endpoint chưa biết, hay ngược lại.
   */
  private recordOnce(
    claim: ClaimedDelivery,
    input: RecordAttemptInput,
  ): Promise<GuardedWriteResult> {
    const outcome = {
      succeeded: input.decision.status === 'succeeded',
      at: input.now,
    };
    return this.deps.store.recordAttempt(claim, input, (tx) =>
      this.deps.endpoints.recordOutcome(claim.endpointId, outcome, tx),
    );
  }
}

/** Đổi outcome thành attempt cần ghi: có mã HTTP thì kèm snippet, không thì nhãn lỗi. */
function toAttempt(
  outcome: SendOutcome,
  startedAt: Date,
  durationMs: number,
): NewAttempt {
  const id = newId('attempt', startedAt.getTime());
  switch (outcome.status) {
    case 'ok':
    case 'http_status':
      return {
        id,
        startedAt,
        durationMs,
        httpStatus: outcome.httpStatus,
        responseSnippet: outcome.snippet,
        error: null,
      };
    case 'ssrf_blocked':
    case 'dns':
    case 'tls':
    case 'timeout':
    case 'connection_refused':
    case 'connection_error':
      return {
        id,
        startedAt,
        durationMs,
        httpStatus: null,
        responseSnippet: null,
        error: outcome.status,
      };
  }
}

/**
 * Nhãn ngắn của một outcome: `null` khi 2xx, `http <mã>` hoặc tên lỗi. Dùng cho `last_error` và
 * log; không chứa URL hay snippet vì cả hai đều lộ ra ngoài (API, log, SEC-13).
 */
export function errorLabel(outcome: SendOutcome): string | null {
  switch (outcome.status) {
    case 'ok':
      return null;
    case 'http_status':
      return `http ${outcome.httpStatus}`;
    case 'ssrf_blocked':
    case 'dns':
    case 'tls':
    case 'timeout':
    case 'connection_refused':
    case 'connection_error':
      return outcome.status;
  }
}
