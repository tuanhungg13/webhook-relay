import type pg from 'pg';
import { idFromUuid } from '../../src/core/id.js';
import { PostgresPendingDeliveryStore } from '../../src/features/delivery/adapters/postgres/pending-delivery-store.js';
import { FanOutEvent } from '../../src/features/delivery/use-cases/fan-out-event.use-case.js';
import { PostgresEndpointContracts } from '../../src/features/endpoints/adapters/postgres/endpoint-contracts.js';
import { PostgresEventContracts } from '../../src/features/ingestion/adapters/postgres/event-contracts.js';
import { systemClock } from '../../src/platform/clock.js';

/** Use case fan-out thật trên `pool`, ghép như `dispatcher`. */
export function createFanOut(pool: pg.Pool): FanOutEvent {
  return new FanOutEvent({
    events: new PostgresEventContracts(pool),
    endpoints: new PostgresEndpointContracts(pool),
    store: new PostgresPendingDeliveryStore(pool),
    clock: systemClock,
  });
}

/**
 * Fan-out mọi sự kiện chưa có delivery: thay cho `relay` và `dispatcher` trong các test không quan tâm
 * tới hàng đợi, nên không cần Redis.
 */
export async function fanOutPendingEvents(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM events WHERE dispatched_at IS NULL ORDER BY created_at',
  );
  const fanOut = createFanOut(pool);
  for (const row of rows) await fanOut.execute(idFromUuid('event', row.id));
}
