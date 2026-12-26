import { newId } from '../../src/core/id.js';
import { FAKE_TX } from '../fakes/fake-transaction.js';
import { InMemoryEventStore } from '../fakes/in-memory-event-store.js';
import { describeEventStoreContract } from './event-store.contract.js';

describeEventStoreContract('in-memory', () => {
  const store = new InMemoryEventStore();
  return Promise.resolve({
    store,
    contracts: store,
    readOutbox: () => Promise.resolve([...store.outbox]),
    dispatchedAt: (id) => Promise.resolve(store.dispatchedAt.get(id) ?? null),
    inTransaction: (step) => step(FAKE_TX),
    // Bản giả không kiểm app tồn tại, chỉ cần một ID app mới.
    createApp: () => Promise.resolve(newId('app', Date.now())),
  });
});
