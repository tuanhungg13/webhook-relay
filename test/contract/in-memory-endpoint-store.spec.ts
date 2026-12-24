import { newId } from '../../src/core/id.js';
import { FAKE_TX } from '../fakes/fake-transaction.js';
import { InMemoryEndpointStore } from '../fakes/in-memory-endpoint-store.js';
import { describeEndpointContracts } from './endpoint-contracts.contract.js';
import { describeEndpointStoreContract } from './endpoint-store.contract.js';

describeEndpointStoreContract('in-memory', () =>
  Promise.resolve({
    store: new InMemoryEndpointStore(),
    // Bản giả không kiểm app tồn tại, chỉ cần một ID app mới.
    createApp: () => Promise.resolve(newId('app', Date.now())),
  }),
);

describeEndpointContracts('in-memory', () => {
  const store = new InMemoryEndpointStore();
  return Promise.resolve({
    store,
    contracts: store,
    createApp: () => Promise.resolve(newId('app', Date.now())),
    inTransaction: (step) => step(FAKE_TX),
  });
});
