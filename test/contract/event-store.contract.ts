import { type Id, newId } from '../../src/core/id.js';
import type {
  EventContentReader,
  EventDispatchMarker,
  EventOwnership,
  EventRouteReader,
} from '../../src/features/ingestion/contract/ingestion.contract.js';
import type {
  EventListQuery,
  EventStore,
  IdempotencyClaim,
  NewEvent,
} from '../../src/features/ingestion/ports/event-store.port.js';
import type { TransactionStep } from '../../src/platform/transaction.js';

/**
 * Bản `EventStore` và contract của module ingestion cần kiểm (cùng nhìn một dữ liệu), kèm hàm tạo
 * app (bản Postgres cần dòng thật vì khóa ngoại) và hàm dọn dẹp nếu có.
 */
export interface EventStoreHarness {
  store: EventStore;
  contracts: EventContentReader &
    EventOwnership &
    EventRouteReader &
    EventDispatchMarker;
  createApp: () => Promise<Id<'app'>>;
  /** ID các sự kiện đang nằm trong outbox, theo thứ tự được chuyển. */
  readOutbox: () => Promise<Id<'event'>[]>;
  /** Mốc `dispatched_at` của sự kiện, null khi chưa fan-out. */
  dispatchedAt: (id: Id<'event'>) => Promise<Date | null>;
  /** Chạy `step` trong một transaction rồi commit. */
  inTransaction: (step: TransactionStep) => Promise<void>;
  cleanup?: () => Promise<void>;
}

/** Giờ gốc của các ca test; sự kiện thứ n được tạo sau đó n giây. */
export const BASE_TIME = Date.parse('2026-10-07T10:00:00Z');
/** Thời hạn khóa idempotency dùng trong test: 24 giờ như mặc định. */
export const TTL_MS = 24 * 3_600_000;

/** Dựng một sự kiện cho `appId`, tạo ở giây thứ `second` sau giờ gốc. */
export function buildEvent(
  appId: Id<'app'>,
  overrides: Partial<NewEvent> & { second?: number } = {},
): NewEvent {
  const { second = 0, ...fields } = overrides;
  const createdAt = new Date(BASE_TIME + second * 1000);
  return {
    id: newId('event', createdAt.getTime()),
    appId,
    customerId: 'cus_1',
    type: 'order.created',
    payload: { order_id: 'o1' },
    createdAt,
    ...fields,
  };
}

/** Khóa idempotency gửi lúc `at`: khóa cũ hơn `at - TTL` bị coi là hết hạn. */
export function buildClaim(
  key: string,
  hash: string,
  at: Date,
): IdempotencyClaim {
  return {
    key,
    requestHash: Buffer.from(hash.padEnd(32, '.')),
    expiresBefore: new Date(at.getTime() - TTL_MS),
  };
}

/**
 * Bộ contract test của port `EventStore` (ARCH-21): bản Postgres và bản giả in-memory chạy đúng
 * các ca này. Các ca đồng thời (EC6–EC8) chỉ có ở bản Postgres vì bản giả chạy một luồng.
 *
 * `setup` được gọi trước mỗi ca và phải trả về store RỖNG.
 */
export function describeEventStoreContract(
  name: string,
  setup: () => Promise<EventStoreHarness>,
): void {
  describe(`EventStore contract: ${name}`, () => {
    let harness: EventStoreHarness;
    let store: EventStore;
    let appId: Id<'app'>;
    let otherAppId: Id<'app'>;
    /** Lấy danh sách và đòi kết quả `ok`, trả thẳng các sự kiện để so sánh. */
    const listEvents = async (owner: Id<'app'>, query: EventListQuery) => {
      const result = await store.list(owner, query);
      if (result.status !== 'ok') throw new Error(result.status);
      return result.events;
    };

    beforeEach(async () => {
      harness = await setup();
      store = harness.store;
      appId = await harness.createApp();
      otherAppId = await harness.createApp();
    });

    afterEach(async () => {
      await harness.cleanup?.();
    });

    it('EC1: ingest without a key creates the event; findById returns every field', async () => {
      const event = buildEvent(appId, {
        payload: {
          order_id: 'o1',
          items: [1, 2.5, null, true],
          nested: { a: 'é' },
        },
      });

      expect(await store.ingest({ event, idempotency: null })).toEqual({
        status: 'created',
      });
      expect(await store.findById(appId, event.id)).toEqual({
        id: event.id,
        customerId: 'cus_1',
        type: 'order.created',
        createdAt: event.createdAt,
        payload: event.payload,
      });
    });

    it('EC3: same key and hash → duplicate of the first event, nothing written; other hash → conflict', async () => {
      const first = buildEvent(appId);
      const claim = buildClaim('k1', 'hash-a', first.createdAt);
      await store.ingest({ event: first, idempotency: claim });

      const retry = buildEvent(appId, { second: 5 });
      expect(
        await store.ingest({
          event: retry,
          idempotency: buildClaim('k1', 'hash-a', retry.createdAt),
        }),
      ).toEqual({
        status: 'duplicate',
        eventId: first.id,
        createdAt: first.createdAt,
      });
      expect(
        await store.ingest({
          event: buildEvent(appId, { second: 6 }),
          idempotency: buildClaim('k1', 'hash-b', retry.createdAt),
        }),
      ).toEqual({ status: 'conflict' });

      expect(await store.findById(appId, retry.id)).toBeNull();
      expect(
        await listEvents(appId, { customerId: 'cus_1', limit: 10 }),
      ).toHaveLength(1);
    });

    it('EC3b: the same key in another app is independent', async () => {
      const mine = buildEvent(appId);
      const theirs = buildEvent(otherAppId);
      const hash = 'hash-a';
      await store.ingest({
        event: mine,
        idempotency: buildClaim('k1', hash, mine.createdAt),
      });
      expect(
        await store.ingest({
          event: theirs,
          idempotency: buildClaim('k1', hash, theirs.createdAt),
        }),
      ).toMatchObject({ status: 'created' });
    });

    it('EC2: each new event enters the outbox once; a duplicate or a conflict adds nothing (ING-02)', async () => {
      const event = buildEvent(appId);
      const ingest = (hash: string) =>
        store.ingest({
          event,
          idempotency: buildClaim('k1', hash, event.createdAt),
        });

      expect((await ingest('hash-a')).status).toBe('created');
      expect((await ingest('hash-a')).status).toBe('duplicate');
      expect((await ingest('hash-b')).status).toBe('conflict');
      const other = buildEvent(appId, { second: 1 });
      await store.ingest({ event: other, idempotency: null });

      expect(await harness.readOutbox()).toEqual([event.id, other.id]);
    });

    it('EC4: an expired key creates a new event, and the very next retry is a duplicate of it', async () => {
      const first = buildEvent(appId);
      await store.ingest({
        event: first,
        idempotency: buildClaim('k1', 'hash-a', first.createdAt),
      });

      const afterExpiry = buildEvent(appId, { second: 25 * 3600 });
      expect(
        await store.ingest({
          event: afterExpiry,
          idempotency: buildClaim('k1', 'hash-a', afterExpiry.createdAt),
        }),
      ).toMatchObject({ status: 'created' });

      // Hồi quy: quên đặt lại created_at của khóa thì lần này lại tạo sự kiện thứ ba.
      const retry = buildEvent(appId, { second: 25 * 3600 + 1 });
      expect(
        await store.ingest({
          event: retry,
          idempotency: buildClaim('k1', 'hash-a', retry.createdAt),
        }),
      ).toEqual({
        status: 'duplicate',
        eventId: afterExpiry.id,
        createdAt: afterExpiry.createdAt,
      });
    });

    it('EC5: reads are scoped to the app; list filters, orders newest first and pages by cursor', async () => {
      const events = [
        buildEvent(appId, { second: 1, type: 'order.created' }),
        buildEvent(appId, { second: 2, type: 'order.paid' }),
        buildEvent(appId, { second: 3, type: 'order.created' }),
        buildEvent(appId, { second: 4, customerId: 'cus_2' }),
      ];
      for (const event of events) {
        await store.ingest({ event, idempotency: null });
      }
      const [e1, e2, e3, e4] = events as [
        NewEvent,
        NewEvent,
        NewEvent,
        NewEvent,
      ];

      expect(await store.findById(otherAppId, e1.id)).toBeNull();
      expect(await store.findById(appId, newId('event', BASE_TIME))).toBeNull();

      const all = await listEvents(appId, { customerId: 'cus_1', limit: 10 });
      expect(all).toEqual([
        expect.objectContaining({ id: e3.id }),
        expect.objectContaining({ id: e2.id }),
        expect.objectContaining({ id: e1.id }),
      ]);
      expect(all[0]).not.toHaveProperty('payload');
      expect(
        await listEvents(appId, {
          customerId: 'cus_1',
          type: 'order.created',
          limit: 10,
        }),
      ).toEqual([
        expect.objectContaining({ id: e3.id }),
        expect.objectContaining({ id: e1.id }),
      ]);
      expect(
        await listEvents(appId, {
          customerId: 'cus_1',
          afterId: e3.id,
          limit: 1,
        }),
      ).toEqual([expect.objectContaining({ id: e2.id })]);
      expect(
        await listEvents(otherAppId, { customerId: 'cus_1', limit: 10 }),
      ).toEqual([]);

      // Cursor phải thuộc đúng (app, customer): của app khác, customer khác hay không tồn tại
      // đều là cursor hỏng, không phải trang rỗng (lộ sự tồn tại, API-04).
      for (const [query, cursorOwner] of [
        [{ customerId: 'cus_1', afterId: e1.id }, otherAppId],
        [{ customerId: 'cus_1', afterId: e4.id }, appId],
        [{ customerId: 'cus_1', afterId: newId('event', BASE_TIME) }, appId],
      ] as const) {
        expect(await store.list(cursorOwner, { ...query, limit: 10 })).toEqual({
          status: 'invalid_cursor',
        });
      }
    });

    it('MC5: findContent returns what a webhook needs; an unknown event gives null', async () => {
      const event = buildEvent(appId, { payload: { a: [1, 'é', null] } });
      await store.ingest({ event, idempotency: null });

      expect(await harness.contracts.findContent(event.id)).toEqual({
        id: event.id,
        type: event.type,
        createdAt: event.createdAt,
        payload: event.payload,
      });
      expect(
        await harness.contracts.findContent(newId('event', BASE_TIME)),
      ).toBeNull();
    });

    it('MC7: findRoute returns what fan-out needs and never the payload; an unknown event gives null', async () => {
      const event = buildEvent(appId, { customerId: 'cus_9', type: 'a.b' });
      await store.ingest({ event, idempotency: null });

      expect(await harness.contracts.findRoute(event.id)).toEqual({
        appId,
        customerId: 'cus_9',
        type: 'a.b',
      });
      expect(
        await harness.contracts.findRoute(newId('event', BASE_TIME)),
      ).toBeNull();
    });

    it('MC8: markDispatched sets the mark once and keeps the first time', async () => {
      const event = buildEvent(appId);
      await store.ingest({ event, idempotency: null });
      expect(await harness.dispatchedAt(event.id)).toBeNull();

      const mark = (second: number) =>
        harness.inTransaction((tx) =>
          harness.contracts.markDispatched(
            event.id,
            new Date(BASE_TIME + second * 1_000),
            tx,
          ),
        );
      await mark(1);
      await mark(2);
      expect(await harness.dispatchedAt(event.id)).toEqual(
        new Date(BASE_TIME + 1_000),
      );
    });

    it('MC6: eventBelongsToApp is true only for the owning app (API-04)', async () => {
      const event = buildEvent(appId);
      await store.ingest({ event, idempotency: null });
      const { contracts } = harness;

      expect(await contracts.eventBelongsToApp(appId, event.id)).toBe(true);
      expect(await contracts.eventBelongsToApp(otherAppId, event.id)).toBe(
        false,
      );
      expect(
        await contracts.eventBelongsToApp(appId, newId('event', BASE_TIME)),
      ).toBe(false);
    });
  });
}
