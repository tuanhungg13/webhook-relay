import { newId } from '../../../core/id.js';
import { InMemoryDeliveryQueryStore } from '../../../../test/fakes/in-memory-delivery-query-store.js';
import type { DeliverySummary } from '../ports/delivery-query-store.port.js';
import { GetDelivery } from './get-delivery.use-case.js';
import { ListDeliveries } from './list-deliveries.use-case.js';

/** Giờ gốc của các ca test. */
const BASE_MS = Date.parse('2026-10-08T10:00:00Z');

/** Store giả có một app, một endpoint và `count` delivery, delivery sau mới hơn 1 giây. */
function setup(count: number) {
  const store = new InMemoryDeliveryQueryStore();
  const appId = newId('app', BASE_MS);
  const endpointId = newId('endpoint', BASE_MS);
  store.endpointApps.set(endpointId, appId);
  for (let i = 0; i < count; i++) {
    const createdAt = new Date(BASE_MS + i * 1_000);
    const delivery: DeliverySummary = {
      id: newId('delivery', createdAt.getTime()),
      eventId: newId('event', createdAt.getTime()),
      endpointId,
      status: 'pending',
      failedReason: null,
      attemptCount: 0,
      nextAttemptAt: createdAt,
      lastError: null,
      createdAt,
      updatedAt: createdAt,
    };
    store.deliveries.push(delivery);
  }
  const newest = [...store.deliveries].reverse().map((d) => d.id);
  return { store, appId, endpointId, newest };
}

// U2
describe('ListDeliveries', () => {
  it('returns a page and the last id as nextAfterId when more remain', async () => {
    const { store, appId, endpointId, newest } = setup(3);
    const result = await new ListDeliveries(store).execute({
      appId,
      endpointId,
      limit: 2,
    });
    expect(result).toEqual({
      status: 'ok',
      deliveries: expect.any(Array),
      nextAfterId: newest[1],
    });
    if (result.status !== 'ok') throw new Error(result.status);
    expect(result.deliveries.map((d) => d.id)).toEqual(newest.slice(0, 2));
  });

  it('returns nextAfterId null when the page is exactly the rest', async () => {
    const { store, appId, endpointId } = setup(2);
    const result = await new ListDeliveries(store).execute({
      appId,
      endpointId,
      limit: 2,
    });
    if (result.status !== 'ok') throw new Error(result.status);
    expect(result.deliveries).toHaveLength(2);
    expect(result.nextAfterId).toBeNull();
  });

  it('passes invalid_cursor through', async () => {
    const { store, appId, endpointId } = setup(1);
    const result = await new ListDeliveries(store).execute({
      appId,
      endpointId,
      afterId: newId('delivery', BASE_MS),
      limit: 2,
    });
    expect(result).toEqual({ status: 'invalid_cursor' });
  });
});

// U3
describe('GetDelivery', () => {
  it('finds a delivery of the app and not_found for another app', async () => {
    const { store, appId, newest } = setup(1);
    const useCase = new GetDelivery(store);
    const found = await useCase.execute({ appId, id: newest[0]! });
    expect(found).toMatchObject({
      status: 'found',
      delivery: { id: newest[0], attempts: [] },
    });
    expect(
      await useCase.execute({ appId: newId('app', BASE_MS), id: newest[0]! }),
    ).toEqual({ status: 'not_found' });
  });
});
