import type {
  AttemptRecord,
  DeliveryFailedReason,
  DeliveryStatus,
  DeliverySummary,
} from '../../src/features/delivery/domain/delivery.js';
import { type Id, newId } from '../../src/core/id.js';
import type {
  DeliveryListQuery,
  DeliveryQueryStore,
} from '../../src/features/delivery/ports/delivery-query-store.port.js';
import type { PendingDeliveryStore } from '../../src/features/delivery/ports/pending-delivery-store.port.js';
import type { EventDeliveryReader } from '../../src/features/ingestion/contract/ingestion.contract.js';

/** Mốc thời gian gốc của các ca test; delivery dựng cách mốc này vài giây. */
export const BASE = new Date('2026-10-08T10:00:00Z');

/** Mốc cách `BASE` một số giây `s`. */
export const atSecond = (s: number) => new Date(BASE.getTime() + s * 1_000);

/** Một delivery mà test cần dựng; trường bỏ trống lấy mặc định của harness. */
export interface QueryDeliverySeed {
  endpointId: Id<'endpoint'>;
  /** Mặc định: một sự kiện mới. */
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

/** Phần tạo và đọc delivery cần kiểm (cùng nhìn một dữ liệu), kèm các hàm dựng dữ liệu. */
export interface DeliveryQueryStoreHarness {
  store: DeliveryQueryStore;
  /** Contract mà delivery hiện thực cho module ingestion. */
  eventDeliveries: EventDeliveryReader;
  pending: PendingDeliveryStore;
  addEndpoint: () => Promise<Id<'endpoint'>>;
  addEvent: () => Promise<Id<'event'>>;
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
 * Bộ contract test của các port tạo và đọc delivery (ARCH-21): bản Postgres và bản giả in-memory
 * chạy đúng các ca này. `setup` được gọi trước mỗi ca và phải trả về store RỖNG. Kiểm quyền app
 * không nằm ở đây mà ở use case (ARCH-18).
 */
export function describeDeliveryQueryStoreContract(
  name: string,
  setup: () => Promise<DeliveryQueryStoreHarness>,
): void {
  describe(`DeliveryQueryStore contract: ${name}`, () => {
    let h: DeliveryQueryStoreHarness;
    /** Danh sách theo `query`, chỉ lấy ID. */
    const listIds = async (query: DeliveryListQuery) =>
      (await h.store.list(query)).map((d) => d.id);
    /** Đi hết các trang `limit` phần tử, nối ID lại theo thứ tự. */
    const walkPages = async (query: DeliveryListQuery) => {
      const ids: Id<'delivery'>[] = [];
      let after: DeliverySummary | undefined;
      for (;;) {
        const page = await h.store.list({ ...query, after });
        ids.push(...page.map((d) => d.id));
        if (page.length < query.limit) return ids;
        after = page.at(-1);
      }
    };

    beforeEach(async () => {
      h = await setup();
    });

    afterEach(async () => {
      await h.cleanup?.();
    });

    it('DC1: findById returns every field, listAttempts the attempts oldest first', async () => {
      const endpointId = await h.addEndpoint();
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

      expect(await h.store.findById(delivery.id)).toEqual(delivery);
      expect(await h.store.listAttempts(delivery.id)).toEqual([
        attempts[1],
        attempts[0],
        attempts[2],
      ]);
      const unknown = newId('delivery', BASE.getTime());
      expect(await h.store.findById(unknown)).toBeNull();
      expect(await h.store.listAttempts(unknown)).toEqual([]);
    });

    it('DC2: filters by event, endpoint, both, status and failed_reason (AND), newest first', async () => {
      const ep1 = await h.addEndpoint();
      const ep2 = await h.addEndpoint();
      const event = await h.addEvent();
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
      const endpointId = await h.addEndpoint();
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

    it('DC4: createPending creates due deliveries that listByEvent returns oldest first', async () => {
      const endpointIds = [await h.addEndpoint(), await h.addEndpoint()];
      const eventId = await h.addEvent();
      const targets = endpointIds.map((endpointId, i) => ({
        id: newId('delivery', atSecond(i).getTime()),
        endpointId,
      }));

      expect(await h.eventDeliveries.listByEvent(eventId)).toEqual([]);
      const step = vi.fn(() => Promise.resolve());
      await h.pending.createPending(
        { eventId, createdAt: BASE, targets },
        step,
      );
      expect(step).toHaveBeenCalledTimes(1);

      expect(await h.eventDeliveries.listByEvent(eventId)).toEqual(
        targets.map((target) => ({
          ...target,
          status: 'pending',
          attemptCount: 0,
        })),
      );
      expect(await h.store.findById(targets[0]!.id)).toEqual({
        ...targets[0],
        eventId,
        status: 'pending',
        failedReason: null,
        attemptCount: 0,
        nextAttemptAt: BASE,
        lastError: null,
        createdAt: BASE,
        updatedAt: BASE,
      });
    });

    it('DC7: createPending again keeps the first deliveries and only adds new endpoints (DIS-02, DIS-04)', async () => {
      const [first, second] = [await h.addEndpoint(), await h.addEndpoint()];
      const eventId = await h.addEvent();
      /** Fan-out lúc giây thứ `second` tới các endpoint; mỗi lần sinh ID delivery mới. */
      const create = (at: number, endpointIds: Id<'endpoint'>[]) =>
        h.pending.createPending(
          {
            eventId,
            createdAt: atSecond(at),
            targets: endpointIds.map((endpointId) => ({
              id: newId('delivery', atSecond(at).getTime()),
              endpointId,
            })),
          },
          () => Promise.resolve(),
        );

      await create(0, [first]);
      const [original] = await h.eventDeliveries.listByEvent(eventId);
      await create(1, [first, second]);

      const deliveries = await h.eventDeliveries.listByEvent(eventId);
      expect(deliveries).toEqual([
        original,
        expect.objectContaining({ endpointId: second }),
      ]);
    });

    it('DC8: a failing onCreated cancels every delivery', async () => {
      const endpointId = await h.addEndpoint();
      const eventId = await h.addEvent();
      const targets = [{ id: newId('delivery', BASE.getTime()), endpointId }];

      await expect(
        h.pending.createPending({ eventId, createdAt: BASE, targets }, () =>
          Promise.reject(new Error('marking failed')),
        ),
      ).rejects.toThrow('marking failed');

      expect(await h.eventDeliveries.listByEvent(eventId)).toEqual([]);
    });
  });
}
