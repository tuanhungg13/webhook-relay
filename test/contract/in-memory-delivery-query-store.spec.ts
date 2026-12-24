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
    appId: newId('app', BASE.getTime()),
    otherAppId: newId('app', BASE.getTime()),
    addEndpoint: (appId) => {
      const id = newId('endpoint', BASE.getTime());
      store.endpointApps.set(id, appId);
      return Promise.resolve(id);
    },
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
