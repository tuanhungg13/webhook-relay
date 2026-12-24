import { newId } from '../../src/core/id.js';
import type { DeliverySummary } from '../../src/features/delivery/ports/delivery-query-store.port.js';
import { InMemoryDeliveryQueryStore } from '../fakes/in-memory-delivery-query-store.js';
import {
  BASE,
  describeDeliveryQueryStoreContract,
} from './delivery-query-store.contract.js';

describeDeliveryQueryStoreContract('in-memory', () => {
  const store = new InMemoryDeliveryQueryStore();
  return Promise.resolve({
    store,
    eventDeliveries: store,
    insertPending: (deliveries) => store.insertPending(deliveries),
    addEndpoint: () => Promise.resolve(newId('endpoint', BASE.getTime())),
    addEvent: () => Promise.resolve(newId('event', BASE.getTime())),
    addDelivery: (seed) => {
      const createdAt = seed.createdAt ?? BASE;
      const status = seed.status ?? 'pending';
      const delivery: DeliverySummary = {
        id: newId('delivery', createdAt.getTime()),
        eventId: seed.eventId ?? newId('event', createdAt.getTime()),
        endpointId: seed.endpointId,
        status,
        failedReason:
          status === 'failed' ? (seed.failedReason ?? 'exhausted') : null,
        attemptCount: seed.attemptCount ?? 0,
        nextAttemptAt: seed.nextAttemptAt ?? BASE,
        lastError: seed.lastError ?? null,
        createdAt,
        updatedAt: createdAt,
      };
      store.deliveries.push(delivery);
      return Promise.resolve(structuredClone(delivery));
    },
    addAttempt: (deliveryId, attempt) => {
      store.attempts.push({ deliveryId, attempt });
      return Promise.resolve();
    },
  });
});
