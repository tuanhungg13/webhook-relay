import { FAKE_TX } from '../../../../test/fakes/fake-transaction.js';
import { InMemoryDeliveryQueryStore } from '../../../../test/fakes/in-memory-delivery-query-store.js';
import { type Id, newId } from '../../../core/id.js';
import { FanOutEvent } from './fan-out-event.use-case.js';

/** Giờ của sự kiện trong các ca test. */
const NOW = new Date('2026-10-08T10:00:00Z');
/** Sự kiện vừa được nhận. */
const EVENT = {
  id: newId('event', NOW.getTime()),
  appId: newId('app', NOW.getTime()),
  customerId: 'cus_1',
  type: 'order.created',
  createdAt: NOW,
};

/** Use case với module endpoints giả luôn trả `subscribed`. */
function setup(subscribed: Id<'endpoint'>[]) {
  const store = new InMemoryDeliveryQueryStore();
  const findSubscribed = vi.fn(() => Promise.resolve(subscribed));
  const useCase = new FanOutEvent({ findSubscribed }, store);
  return { store, findSubscribed, useCase };
}

describe('FanOutEvent', () => {
  it('creates one pending delivery per subscribed endpoint, in the given transaction', async () => {
    const endpointIds = [
      newId('endpoint', NOW.getTime()),
      newId('endpoint', NOW.getTime()),
    ];
    const { store, findSubscribed, useCase } = setup(endpointIds);
    const insert = vi.spyOn(store, 'insertPending');

    await useCase.onEventAccepted(EVENT, FAKE_TX);

    expect(findSubscribed).toHaveBeenCalledWith(EVENT, FAKE_TX);
    expect(insert.mock.calls[0]).toEqual([expect.anything(), FAKE_TX]);
    expect(store.deliveries.map((d) => d.endpointId)).toEqual(endpointIds);
    for (const delivery of store.deliveries) {
      expect(delivery.id).toMatch(/^del_/);
      expect(delivery).toMatchObject({
        eventId: EVENT.id,
        status: 'pending',
        nextAttemptAt: NOW,
      });
    }
  });

  it('writes nothing when no endpoint is subscribed (API-20)', async () => {
    const { store, useCase } = setup([]);
    const insert = vi.spyOn(store, 'insertPending');
    await useCase.onEventAccepted(EVENT, FAKE_TX);
    expect(insert).not.toHaveBeenCalled();
  });
});
