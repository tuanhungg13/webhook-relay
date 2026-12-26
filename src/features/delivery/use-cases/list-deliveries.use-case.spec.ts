import { InMemoryDeliveryQueryStore } from '../../../../test/fakes/in-memory-delivery-query-store.js';
import { type Id, newId } from '../../../core/id.js';
import type { EndpointOwnership } from '../../endpoints/contract/endpoints.contract.js';
import type { EventOwnership } from '../../ingestion/contract/ingestion.contract.js';
import { GetDelivery } from './get-delivery.use-case.js';
import { ListDeliveries } from './list-deliveries.use-case.js';
import { OwnedDeliveries } from './owned-deliveries.js';

/** Giờ gốc của các ca test. */
const BASE_MS = Date.parse('2026-10-08T10:00:00Z');

/**
 * Store giả có app A (một endpoint, `count` delivery, delivery sau mới hơn 1 giây) và app B (một
 * endpoint, một delivery). `owners` đóng vai hai module endpoints và ingestion.
 */
function setup(count: number) {
  const store = new InMemoryDeliveryQueryStore();
  /** ID endpoint hoặc sự kiện → app sở hữu. */
  const owners = new Map<string, Id<'app'>>();
  const owns = (appId: Id<'app'>, id: string) =>
    Promise.resolve(owners.get(id) === appId);
  const endpoints: EndpointOwnership = { endpointBelongsToApp: owns };
  const events: EventOwnership = { eventBelongsToApp: owns };
  const owned = new OwnedDeliveries(store, endpoints, events);

  /** Thêm một app có một endpoint và `n` delivery, mỗi delivery một sự kiện. */
  const addApp = async (n: number) => {
    const appId = newId('app', BASE_MS);
    const endpointId = newId('endpoint', BASE_MS);
    owners.set(endpointId, appId);
    for (let i = 0; i < n; i++) {
      const createdAt = new Date(BASE_MS + i * 1_000);
      const eventId = newId('event', createdAt.getTime());
      owners.set(eventId, appId);
      const id = newId('delivery', createdAt.getTime());
      await store.createPending(
        { eventId, createdAt, targets: [{ id, endpointId }] },
        () => Promise.resolve(),
      );
    }
    const own = store.deliveries.filter((d) => d.endpointId === endpointId);
    return { appId, endpointId, newest: own.reverse() };
  };
  return {
    store,
    addApp,
    list: new ListDeliveries(owned),
    get: new GetDelivery(owned),
    apps: async () => ({ a: await addApp(count), b: await addApp(1) }),
  };
}

// U2
describe('ListDeliveries', () => {
  it('pages with the last id as nextAfterId, then null at the end', async () => {
    const { list, apps } = setup(3);
    const { appId, endpointId, newest } = (await apps()).a;
    const ids = newest.map((d) => d.id);

    const first = await list.execute({ appId, endpointId, limit: 2 });
    if (first.status !== 'ok') throw new Error(first.status);
    expect(first.deliveries.map((d) => d.id)).toEqual(ids.slice(0, 2));
    expect(first.nextAfterId).toBe(ids[1]);

    const last = await list.execute({
      appId,
      endpointId,
      afterId: ids[1],
      limit: 2,
    });
    if (last.status !== 'ok') throw new Error(last.status);
    expect(last.deliveries.map((d) => d.id)).toEqual(ids.slice(2));
    expect(last.nextAfterId).toBeNull();
  });

  it('returns nextAfterId null when the page is exactly the rest', async () => {
    const { list, apps } = setup(2);
    const { appId, endpointId } = (await apps()).a;
    const result = await list.execute({ appId, endpointId, limit: 2 });
    if (result.status !== 'ok') throw new Error(result.status);
    expect(result.deliveries).toHaveLength(2);
    expect(result.nextAfterId).toBeNull();
  });

  // Store không biết app, nên đây là chỗ duy nhất chặn app này đọc delivery của app kia (API-04).
  it("gives an empty page for another app's or an unknown scope, without reading deliveries", async () => {
    const { store, list, apps } = setup(1);
    const { a, b } = await apps();
    const read = vi.spyOn(store, 'list');
    const empty = { status: 'ok', deliveries: [], nextAfterId: null };
    const { appId } = a;
    const theirEvent = b.newest[0]!.eventId;

    for (const scope of [
      { endpointId: b.endpointId },
      { eventId: theirEvent },
      { endpointId: a.endpointId, eventId: theirEvent },
      { endpointId: b.endpointId, eventId: a.newest[0]!.eventId },
      { endpointId: newId('endpoint', BASE_MS) },
    ]) {
      expect(await list.execute({ appId, ...scope, limit: 10 })).toEqual(empty);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects an unknown cursor and another app's delivery as cursor the same way", async () => {
    const { list, apps } = setup(1);
    const { a, b } = await apps();
    for (const afterId of [newId('delivery', BASE_MS), b.newest[0]!.id]) {
      expect(
        await list.execute({
          appId: a.appId,
          endpointId: a.endpointId,
          afterId,
          limit: 2,
        }),
      ).toEqual({ status: 'invalid_cursor' });
    }
  });
});

// U3
describe('GetDelivery', () => {
  it('finds a delivery of the app with its attempts', async () => {
    const { store, get, apps } = setup(1);
    const { appId, newest } = (await apps()).a;
    const attempt = {
      id: newId('attempt', BASE_MS),
      attemptNumber: 1,
      startedAt: new Date(BASE_MS),
      durationMs: 5,
      httpStatus: 500,
      responseSnippet: 'oops',
      error: null,
    };
    store.attempts.push({ deliveryId: newest[0]!.id, attempt });

    expect(await get.execute({ appId, id: newest[0]!.id })).toEqual({
      status: 'found',
      delivery: { ...newest[0], attempts: [attempt] },
    });
  });

  it("answers not_found for another app's delivery without reading its attempts, like an unknown one", async () => {
    const { store, get, apps } = setup(1);
    const { a, b } = await apps();
    const readAttempts = vi.spyOn(store, 'listAttempts');
    for (const id of [b.newest[0]!.id, newId('delivery', BASE_MS)]) {
      expect(await get.execute({ appId: a.appId, id })).toEqual({
        status: 'not_found',
      });
    }
    expect(readAttempts).not.toHaveBeenCalled();
  });
});
