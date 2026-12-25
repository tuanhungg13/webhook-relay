import { InMemoryDeliveryQueryStore } from '../../../../test/fakes/in-memory-delivery-query-store.js';
import { FAKE_TX } from '../../../../test/fakes/fake-transaction.js';
import { type Id, newId } from '../../../core/id.js';
import type { EventRoute } from '../../ingestion/contract/ingestion.contract.js';
import { FanOutEvent } from './fan-out-event.use-case.js';

/** Giờ của dispatcher trong các ca test. */
const NOW = new Date('2026-10-08T10:00:00Z');
/** Sự kiện cần fan-out. */
const EVENT_ID = newId('event', NOW.getTime());
/** Thông tin để tìm endpoint của sự kiện đó. */
const ROUTE: EventRoute = {
  appId: newId('app', NOW.getTime()),
  customerId: 'cus_1',
  type: 'order.created',
};

/** Use case với các module khác được giả: sự kiện có `route`, endpoint khớp là `subscribed`. */
function setup(subscribed: Id<'endpoint'>[], route: EventRoute | null = ROUTE) {
  const store = new InMemoryDeliveryQueryStore();
  const findSubscribed = vi.fn(() => Promise.resolve(subscribed));
  const markDispatched = vi.fn(() => Promise.resolve());
  const useCase = new FanOutEvent({
    events: { findRoute: () => Promise.resolve(route), markDispatched },
    endpoints: { findSubscribed },
    store,
    clock: { now: () => NOW },
  });
  return { store, findSubscribed, markDispatched, useCase };
}

describe('FanOutEvent', () => {
  it('creates one pending delivery per subscribed endpoint, due now, and marks the event', async () => {
    const endpointIds = [
      newId('endpoint', NOW.getTime()),
      newId('endpoint', NOW.getTime()),
    ];
    const { store, findSubscribed, markDispatched, useCase } =
      setup(endpointIds);

    expect(await useCase.execute(EVENT_ID)).toEqual({
      status: 'dispatched',
      endpointCount: 2,
    });

    expect(findSubscribed).toHaveBeenCalledWith(ROUTE);
    expect(markDispatched).toHaveBeenCalledWith(EVENT_ID, NOW, FAKE_TX);
    expect(store.deliveries.map((d) => d.endpointId)).toEqual(endpointIds);
    for (const delivery of store.deliveries) {
      expect(delivery.id).toMatch(/^del_/);
      expect(delivery).toMatchObject({
        eventId: EVENT_ID,
        status: 'pending',
        nextAttemptAt: NOW,
      });
    }
  });

  it('F1: with no subscribed endpoint it creates nothing but still marks the event (API-20, DIS-03)', async () => {
    const { store, markDispatched, useCase } = setup([]);
    expect(await useCase.execute(EVENT_ID)).toEqual({
      status: 'dispatched',
      endpointCount: 0,
    });
    expect(store.deliveries).toEqual([]);
    expect(markDispatched).toHaveBeenCalledTimes(1);
  });

  it('running twice creates no second delivery (DIS-02)', async () => {
    const { store, useCase } = setup([newId('endpoint', NOW.getTime())]);
    await useCase.execute(EVENT_ID);
    await useCase.execute(EVENT_ID);
    expect(store.deliveries).toHaveLength(1);
  });

  it('skips an event that no longer exists', async () => {
    const { findSubscribed, markDispatched, useCase } = setup([], null);
    expect(await useCase.execute(EVENT_ID)).toEqual({ status: 'event_gone' });
    expect(findSubscribed).not.toHaveBeenCalled();
    expect(markDispatched).not.toHaveBeenCalled();
  });
});
