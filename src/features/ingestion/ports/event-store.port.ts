import type { Id } from '../../../core/id.js';
import type { TransactionStep } from '../../../platform/transaction.js';
import type { EventRecord, EventSummary } from '../domain/event.js';

/**
 * Port nhận và đọc sự kiện. Bản thật: `PostgresEventStore`.
 *
 * Mọi hàm đọc nhận `appId` và chỉ thấy sự kiện của app đó: không tồn tại hay của app khác cho
 * cùng một kết quả (API-04).
 */
export interface EventStore {
  /**
   * Lưu sự kiện trong MỘT transaction: khóa idempotency (nếu có) → sự kiện → `onCreated`
   * (ING-02). `onCreated` chỉ chạy khi sự kiện là mới; nó ném lỗi thì sự kiện và khóa cũng bị
   * hủy, lỗi được ném tiếp ra ngoài.
   *
   * Phải đúng khi nhiều lời gọi cùng khóa chạy đồng thời: đúng một lời gọi được `'created'`,
   * các lời gọi còn lại `'duplicate'` hoặc `'conflict'`, không lời gọi nào lỗi (ING-03.5).
   */
  ingest(
    input: { event: NewEvent; idempotency: IdempotencyClaim | null },
    onCreated: TransactionStep,
  ): Promise<IngestOutcome>;

  /** Đọc sự kiện đầy đủ kèm payload. */
  findById(appId: Id<'app'>, id: Id<'event'>): Promise<EventRecord | null>;

  /**
   * Danh sách mới nhất trước (thời gian tạo giảm dần, ID giảm dần). `afterId` phải là sự kiện
   * của đúng (app, customer) đang hỏi; không thì trả `invalid_cursor` thay vì trang rỗng, để
   * cursor của app khác không lộ sự tồn tại của sự kiện (API-04).
   */
  list(appId: Id<'app'>, query: EventListQuery): Promise<EventListResult>;
}

/** Một sự kiện mới sẵn sàng lưu; `id` và `createdAt` do use case sinh (DAT-22). */
export interface NewEvent {
  id: Id<'event'>;
  appId: Id<'app'>;
  customerId: string;
  type: string;
  /** Object JSON đã qua `checkEventPayload`. */
  payload: object;
  createdAt: Date;
}

/** Khóa idempotency kèm lần gửi này (ING-03). */
export interface IdempotencyClaim {
  key: string;
  /** Dấu vân tay (hash) của nội dung: cùng khóa mà khác hash là `conflict`. */
  requestHash: Buffer;
  /** Khóa đã lưu từ TRƯỚC mốc này thì coi như hết hạn và bị ghi đè (API-21). */
  expiresBefore: Date;
}

/**
 * Kết quả nhận một sự kiện:
 * - `'created'`: đã lưu sự kiện, và việc kèm theo (`onCreated`) đã chạy xong;
 * - `'duplicate'`: khóa đã có với cùng nội dung; trả sự kiện cũ, không ghi gì thêm;
 * - `'conflict'`: khóa đã có nhưng nội dung khác; không ghi gì.
 */
export type IngestOutcome =
  | { status: 'created' }
  | { status: 'duplicate'; eventId: Id<'event'>; createdAt: Date }
  | { status: 'conflict' };

/** Điều kiện lấy danh sách sự kiện: bắt buộc `customerId` để luôn dùng được chỉ mục. */
export interface EventListQuery {
  customerId: string;
  type?: string;
  afterId?: Id<'event'>;
  limit: number;
}

/** Kết quả danh sách: các sự kiện, hoặc `invalid_cursor` khi `afterId` nằm ngoài phạm vi đang hỏi. */
export type EventListResult =
  { status: 'ok'; events: EventSummary[] } | { status: 'invalid_cursor' };
