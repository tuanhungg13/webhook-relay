import type {
  DeliveryFailedReason,
  DeliveryStatus,
} from '../../src/core/delivery-state.js';
import { type Id, newId } from '../../src/core/id.js';
import type {
  AttemptRecord,
  DeliveryListQuery,
  DeliveryQueryStore,
  DeliverySummary,
} from '../../src/features/delivery/ports/delivery-query-store.port.js';

/** Mốc thời gian gốc của các ca test; delivery dựng cách mốc này vài giây. */
export const BASE = new Date('2026-10-08T10:00:00Z');

/** Mốc cách `BASE` một số giây `s`. */
export const atSecond = (s: number) => new Date(BASE.getTime() + s * 1_000);

/** Một delivery mà test cần dựng; trường bỏ trống lấy mặc định của harness. */
export interface QueryDeliverySeed {
  endpointId: Id<'endpoint'>;
  /** Mặc định: một sự kiện mới cùng app với endpoint. */
  eventId?: Id<'event'>;
  /** Mặc định `pending`. */
  status?: DeliveryStatus;
  /** Chỉ dùng khi `failed`; mặc định `exhausted`. */
  failedReason?: DeliveryFailedReason;
  /** Mặc định `BASE`. */
  createdAt?: Date;
  /** Mặc định 0. */
  attemptCount?: number;
  /** Mặc định `BASE`. */
  nextAttemptAt?: Date;
  lastError?: string | null;
}

/** Bản `DeliveryQueryStore` cần kiểm, kèm hai app và các hàm dựng dữ liệu. */
export interface DeliveryQueryStoreHarness {
  store: DeliveryQueryStore;
  /** App đang hỏi. */
  appId: Id<'app'>;
  /** App khác, để kiểm không thấy dữ liệu của nhau (API-04). */
  otherAppId: Id<'app'>;
  addEndpoint: (
    appId: Id<'app'>,
    options?: { deleted?: boolean },
  ) => Promise<Id<'endpoint'>>;
  addEvent: (appId: Id<'app'>) => Promise<Id<'event'>>;
  /** Dựng delivery, trả delivery đúng như store phải đọc ra. */
  addDelivery: (seed: QueryDeliverySeed) => Promise<DeliverySummary>;
  addAttempt: (
    deliveryId: Id<'delivery'>,
    attempt: AttemptRecord,
  ) => Promise<void>;
  cleanup?: () => Promise<void>;
}

/** Attempt số `n` trả mã HTTP `status`, hoặc lỗi `timeout` khi `status` là null. */
export function attemptRecord(n: number, status: number | null): AttemptRecord {
  const startedAt = atSecond(n);
  return {
    id: newId('attempt', startedAt.getTime()),
    attemptNumber: n,
    startedAt,
    durationMs: 100 + n,
    httpStatus: status,
    responseSnippet: status === null ? null : `body ${status}`,
    error: status === null ? 'timeout' : null,
  };
}

/** Thứ tự "mới nhất trước" của port: thời gian tạo giảm dần, ID giảm dần. */
export function newestFirst(a: DeliverySummary, b: DeliverySummary): number {
  const byTime = b.createdAt.getTime() - a.createdAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : -1;
}

/**
 * Bộ contract test của port `DeliveryQueryStore` (ARCH-21): bản Postgres và bản giả in-memory
 * chạy đúng các ca này. `setup` được gọi trước mỗi ca và phải trả về store RỖNG (chỉ có hai app).
 */
export function describeDeliveryQueryStoreContract(
  name: string,
  setup: () => Promise<DeliveryQueryStoreHarness>,
): void {
  describe(`DeliveryQueryStore contract: ${name}`, () => {
    let h: DeliveryQueryStoreHarness;
    /** Danh sách của app đang hỏi; trả mảng ID, ném lỗi nếu ra `invalid_cursor`. */
    const listIds = async (query: DeliveryListQuery) => {
      const found = await h.store.list(h.appId, query);
      if (found === 'invalid_cursor') throw new Error('invalid_cursor');
      return found.map((d) => d.id);
    };
    /** Đi hết các trang `limit` phần tử, nối ID lại theo thứ tự. */
    const walkPages = async (query: DeliveryListQuery) => {
      const ids: Id<'delivery'>[] = [];
      let afterId: Id<'delivery'> | undefined;
      for (;;) {
        const page = await listIds({ ...query, afterId });
        ids.push(...page);
        if (page.length < query.limit) return ids;
        afterId = page.at(-1);
      }
    };

    beforeEach(async () => {
      h = await setup();
    });

    afterEach(async () => {
      await h.cleanup?.();
    });

    it('DC1: findById returns every field and attempts oldest first; another app gets null', async () => {
      const endpointId = await h.addEndpoint(h.appId);
      const delivery = await h.addDelivery({
        endpointId,
        status: 'failed',
        failedReason: 'exhausted',
        attemptCount: 3,
        lastError: 'http 500',
      });
      // Ghi lệch thứ tự để chắc store tự sắp theo `attemptNumber`.
      const attempts = [
        attemptRecord(2, null),
        attemptRecord(1, 500),
        attemptRecord(3, 503),
      ];
      for (const attempt of attempts) await h.addAttempt(delivery.id, attempt);

      const found = await h.store.findById(h.appId, delivery.id);
      expect(found).toEqual({
        ...delivery,
        attempts: [attempts[1], attempts[0], attempts[2]],
      });
      expect(await h.store.findById(h.otherAppId, delivery.id)).toBeNull();
      expect(
        await h.store.findById(h.appId, newId('delivery', BASE.getTime())),
      ).toBeNull();
    });

    it('DC2: filters by event, endpoint, both, status and failed_reason (AND), newest first', async () => {
      const ep1 = await h.addEndpoint(h.appId);
      const ep2 = await h.addEndpoint(h.appId);
      const event = await h.addEvent(h.appId);
      const e1 = await h.addDelivery({
        endpointId: ep1,
        eventId: event,
        createdAt: atSecond(10),
      });
      const e2 = await h.addDelivery({
        endpointId: ep2,
        eventId: event,
        status: 'succeeded',
        createdAt: atSecond(10),
      });
      const old = await h.addDelivery({
        endpointId: ep1,
        status: 'failed',
        failedReason: 'endpoint_disabled',
        createdAt: atSecond(1),
      });
      const mid = await h.addDelivery({
        endpointId: ep1,
        status: 'failed',
        failedReason: 'exhausted',
        createdAt: atSecond(5),
      });
      const limit = 10;

      expect(await listIds({ eventId: event, limit })).toEqual(
        [e1, e2].sort(newestFirst).map((d) => d.id),
      );
      expect(await listIds({ endpointId: ep1, limit })).toEqual([
        e1.id,
        mid.id,
        old.id,
      ]);
      expect(await listIds({ eventId: event, endpointId: ep2, limit })).toEqual(
        [e2.id],
      );
      expect(
        await listIds({ endpointId: ep1, status: 'failed', limit }),
      ).toEqual([mid.id, old.id]);
      expect(
        await listIds({ endpointId: ep1, failedReason: 'exhausted', limit }),
      ).toEqual([mid.id]);
      expect(
        await listIds({ eventId: event, status: 'succeeded', limit }),
      ).toEqual([e2.id]);
      // Lọc là phép AND đơn thuần: lý do `failed` cùng trạng thái khác `failed` → rỗng.
      expect(
        await listIds({
          endpointId: ep1,
          status: 'pending',
          failedReason: 'exhausted',
          limit,
        }),
      ).toEqual([]);
    });

    it('DC3: paging through mixed statuses and equal timestamps gives every delivery once, in order', async () => {
      const endpointId = await h.addEndpoint(h.appId);
      const statuses: DeliveryStatus[] = [
        'succeeded',
        'pending',
        'failed',
        'in_flight',
        'succeeded',
      ];
      const all: DeliverySummary[] = [];
      for (let i = 0; i < 40; i++) {
        all.push(
          await h.addDelivery({
            endpointId,
            status: statuses[i % statuses.length],
            // Mỗi 3 delivery chung một mốc: kiểm cắt trang đúng giữa các dòng cùng `created_at`.
            createdAt: atSecond(Math.floor(i / 3)),
          }),
        );
      }

      const expected = [...all].sort(newestFirst).map((d) => d.id);
      expect(await walkPages({ endpointId, limit: 7 })).toEqual(expected);
      expect(await walkPages({ endpointId, limit: 1 })).toEqual(expected);
      expect(
        await walkPages({ endpointId, status: 'succeeded', limit: 4 }),
      ).toEqual(
        all
          .filter((d) => d.status === 'succeeded')
          .sort(newestFirst)
          .map((d) => d.id),
      );
    });

    it('DC4: another app sees nothing; its delivery as cursor is invalid', async () => {
      const mine = await h.addEndpoint(h.appId);
      const theirs = await h.addEndpoint(h.otherAppId);
      const theirEvent = await h.addEvent(h.otherAppId);
      const their = await h.addDelivery({
        endpointId: theirs,
        eventId: theirEvent,
      });
      await h.addDelivery({ endpointId: mine });

      expect(await listIds({ endpointId: theirs, limit: 10 })).toEqual([]);
      expect(await listIds({ eventId: theirEvent, limit: 10 })).toEqual([]);
      expect(
        await listIds({
          endpointId: newId('endpoint', BASE.getTime()),
          limit: 10,
        }),
      ).toEqual([]);
      expect(
        await h.store.list(h.appId, {
          endpointId: mine,
          afterId: their.id,
          limit: 10,
        }),
      ).toBe('invalid_cursor');
      expect(
        await h.store.list(h.appId, {
          endpointId: mine,
          afterId: newId('delivery', BASE.getTime()),
          limit: 10,
        }),
      ).toBe('invalid_cursor');
    });

    it('DC5: deliveries of a soft-deleted endpoint stay readable and listable', async () => {
      const endpointId = await h.addEndpoint(h.appId, { deleted: true });
      const delivery = await h.addDelivery({
        endpointId,
        status: 'failed',
        failedReason: 'endpoint_deleted',
      });

      expect(await h.store.findById(h.appId, delivery.id)).toEqual({
        ...delivery,
        attempts: [],
      });
      expect(await listIds({ endpointId, limit: 10 })).toEqual([delivery.id]);
      expect(await listIds({ eventId: delivery.eventId, limit: 10 })).toEqual([
        delivery.id,
      ]);
    });
  });
}
