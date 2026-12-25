import type { Id } from '../../src/core/id.js';
import type {
  EventContent,
  EventContentReader,
  EventOwnership,
} from '../../src/features/ingestion/contract/ingestion.contract.js';
import type {
  EventRecord,
  EventSummary,
} from '../../src/features/ingestion/domain/event.js';
import type {
  EventListQuery,
  EventListResult,
  EventStore,
  IdempotencyClaim,
  IngestOutcome,
  NewEvent,
} from '../../src/features/ingestion/ports/event-store.port.js';
import type { TransactionStep } from '../../src/platform/transaction.js';
import { FAKE_TX } from './fake-transaction.js';

/** Một khóa idempotency đã lưu. */
interface StoredKey {
  eventId: Id<'event'>;
  requestHash: Buffer;
  createdAt: Date;
}

/**
 * Bản giả của module ingestion lưu trong bộ nhớ, dùng cho test không cần Postgres: vừa là
 * `EventStore`, vừa là các contract mở cho module khác. Chạy qua cùng các bộ contract test với
 * bản Postgres (ARCH-21).
 *
 * Luôn trả BẢN SAO (`structuredClone`) như Postgres trả dòng mới mỗi lần đọc.
 */
export class InMemoryEventStore
  implements EventStore, EventContentReader, EventOwnership
{
  private readonly events = new Map<Id<'event'>, NewEvent>();
  private readonly keys = new Map<string, StoredKey>();

  /**
   * Khóa (nếu có) → sự kiện → `onCreated`, y như một transaction của bản Postgres. Bộ nhớ không
   * hủy được, nên `onCreated` chạy TRƯỚC khi ghi: nó ném lỗi thì chưa có gì được lưu.
   */
  async ingest(
    input: { event: NewEvent; idempotency: IdempotencyClaim | null },
    onCreated: TransactionStep,
  ): Promise<IngestOutcome> {
    const { event, idempotency } = input;
    const mapKey = `${event.appId}|${idempotency?.key}`;
    if (idempotency) {
      const existing = this.keys.get(mapKey);
      // Giống `WHERE created_at < expiresBefore` của Postgres: chỉ khóa còn hạn mới chặn.
      if (existing && existing.createdAt >= idempotency.expiresBefore) {
        return this.classify(existing, idempotency);
      }
    }
    await onCreated(FAKE_TX);
    if (idempotency) {
      this.keys.set(mapKey, {
        eventId: event.id,
        requestHash: idempotency.requestHash,
        createdAt: event.createdAt,
      });
    }
    this.events.set(event.id, structuredClone(event));
    return { status: 'created' };
  }

  /** Đọc sự kiện của app kèm payload. */
  findById(appId: Id<'app'>, id: Id<'event'>): Promise<EventRecord | null> {
    const stored = this.events.get(id);
    if (!stored || stored.appId !== appId) return Promise.resolve(null);
    return Promise.resolve({
      ...toSummary(stored),
      payload: structuredClone(stored.payload),
    });
  }

  /** Nội dung để gửi webhook; không kiểm app, như bản Postgres. */
  findContent(id: Id<'event'>): Promise<EventContent | null> {
    const stored = this.events.get(id);
    if (!stored) return Promise.resolve(null);
    const { type, createdAt, payload } = stored;
    return Promise.resolve(structuredClone({ id, type, createdAt, payload }));
  }

  /** Sự kiện có tồn tại và thuộc app không. */
  eventBelongsToApp(appId: Id<'app'>, id: Id<'event'>): Promise<boolean> {
    return Promise.resolve(this.events.get(id)?.appId === appId);
  }

  /**
   * Danh sách mới nhất trước. Cursor chỉ hợp lệ nếu trỏ tới sự kiện của đúng (app, customer).
   */
  list(appId: Id<'app'>, query: EventListQuery): Promise<EventListResult> {
    const inScope = [...this.events.values()].filter(
      (event) => event.appId === appId && event.customerId === query.customerId,
    );
    const cursor = query.afterId
      ? inScope.find((event) => event.id === query.afterId)
      : undefined;
    if (query.afterId && !cursor)
      return Promise.resolve({ status: 'invalid_cursor' });
    const found = inScope
      .filter((event) => query.type === undefined || event.type === query.type)
      .filter((event) => !cursor || isBefore(event, cursor))
      .sort((a, b) => (isBefore(a, b) ? 1 : -1))
      .slice(0, query.limit);
    return Promise.resolve({ status: 'ok', events: found.map(toSummary) });
  }

  /** Cùng hash là trùng (trả sự kiện cũ), khác hash là xung đột. */
  private classify(key: StoredKey, claim: IdempotencyClaim): IngestOutcome {
    if (!key.requestHash.equals(claim.requestHash))
      return { status: 'conflict' };
    const original = this.events.get(key.eventId);
    if (!original) throw new Error('idempotency key points to a missing event');
    return {
      status: 'duplicate',
      eventId: original.id,
      createdAt: original.createdAt,
    };
  }
}

/** `a` cũ hơn `b` theo (thời gian tạo, ID): đúng thứ tự `ORDER BY created_at, id` của Postgres. */
function isBefore(a: NewEvent, b: NewEvent): boolean {
  const byTime = a.createdAt.getTime() - b.createdAt.getTime();
  return byTime !== 0 ? byTime < 0 : a.id < b.id;
}

/** Bỏ payload, chỉ giữ phần của danh sách. */
function toSummary(event: NewEvent): EventSummary {
  return {
    id: event.id,
    customerId: event.customerId,
    type: event.type,
    createdAt: event.createdAt,
  };
}
