import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresAccessStore } from '../../src/features/access/adapters/postgres/access-store.js';
import { PostgresDeliveryQueryStore } from '../../src/features/delivery/adapters/postgres/delivery-query-store.js';
import { PostgresPendingDeliveryStore } from '../../src/features/delivery/adapters/postgres/pending-delivery-store.js';
import { PostgresEndpointStore } from '../../src/features/endpoints/adapters/postgres/endpoint-store.js';
import { runMigrations } from '../../src/adapters/postgres/migrator.js';
import {
  toTransaction,
  withTransaction,
} from '../../src/adapters/postgres/transaction.js';
import { type Id, idFromUuid, idToUuid, newId } from '../../src/core/id.js';
import { CreateApp } from '../../src/features/access/use-cases/create-app.use-case.js';
import type { DeliverySummary } from '../../src/features/delivery/ports/delivery-query-store.port.js';
import { systemClock } from '../../src/platform/clock.js';
import { createLogger } from '../../src/platform/logger.js';
import {
  BASE,
  describeDeliveryQueryStoreContract,
  type QueryDeliverySeed,
} from '../contract/delivery-query-store.contract.js';
import { buildEndpoint } from '../contract/endpoint-store.contract.js';
import { createTestDatabase } from './postgres-test-db.js';

/** Một nút trong kế hoạch chạy dạng `EXPLAIN (FORMAT JSON)`. */
interface PlanNode {
  'Node Type': string;
  Plans?: PlanNode[];
}

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: pg.Pool;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = new pg.Pool({ connectionString: db.url, max: 5 });
  await runMigrations(pool, createLogger({ mode: 'test', level: 'silent' }));
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** Tạo một app mới, trả ID. */
async function createApp(): Promise<Id<'app'>> {
  const { appId } = await new CreateApp(
    new PostgresAccessStore(pool),
    systemClock,
  ).execute({ name: 'ShopX' });
  return appId;
}

/** Thêm endpoint của `appId` bằng store thật. */
async function addEndpoint(appId: Id<'app'>): Promise<Id<'endpoint'>> {
  const endpoints = new PostgresEndpointStore(pool);
  const endpoint = buildEndpoint(appId);
  await endpoints.insertWithinLimit(endpoint, 1_000);
  return endpoint.id;
}

/** Thêm một sự kiện của `appId` lúc `createdAt`. */
async function addEvent(
  appId: Id<'app'>,
  createdAt = BASE,
): Promise<Id<'event'>> {
  const id = newId('event', createdAt.getTime());
  await pool.query(
    `INSERT INTO events (id, app_id, customer_id, type, payload, created_at, dispatched_at)
     VALUES ($1, $2, 'cus_1', 'order.created', '{}', $3, $3)`,
    [idToUuid(id), idToUuid(appId), createdAt],
  );
  return id;
}

/**
 * Thêm delivery bằng dòng thật. Delivery `in_flight` cần lease (CHECK của schema) nên được gán
 * một lease giả; sự kiện mặc định là sự kiện mới cùng app với endpoint.
 */
async function addDelivery(seed: QueryDeliverySeed): Promise<DeliverySummary> {
  const createdAt = seed.createdAt ?? BASE;
  const status = seed.status ?? 'pending';
  let eventId = seed.eventId;
  if (!eventId) {
    const { rows } = await pool.query<{ app_id: string }>(
      'SELECT app_id FROM endpoints WHERE id = $1',
      [idToUuid(seed.endpointId)],
    );
    eventId = await addEvent(idFromUuid('app', rows[0]!.app_id), createdAt);
  }
  const delivery: DeliverySummary = {
    id: newId('delivery', createdAt.getTime()),
    eventId,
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
  const inFlight = status === 'in_flight';
  await pool.query(
    `INSERT INTO deliveries (id, event_id, endpoint_id, status, failed_reason, attempt_count,
       next_attempt_at, lease_until, lease_token, gate_blocked_count, last_error,
       created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $11, $11)`,
    [
      idToUuid(delivery.id),
      idToUuid(delivery.eventId),
      idToUuid(delivery.endpointId),
      status,
      delivery.failedReason,
      delivery.attemptCount,
      delivery.nextAttemptAt,
      inFlight ? BASE : null,
      inFlight ? randomUUID() : null,
      delivery.lastError,
      createdAt,
    ],
  );
  return delivery;
}

describeDeliveryQueryStoreContract('postgres', async () => {
  await pool.query('TRUNCATE apps CASCADE');
  const appId = await createApp();
  const store = new PostgresDeliveryQueryStore(pool);
  return {
    store,
    eventDeliveries: store,
    insertPending: (deliveries) =>
      withTransaction(pool, (client) =>
        new PostgresPendingDeliveryStore().insertPending(
          deliveries,
          toTransaction(client),
        ),
      ),
    addEndpoint: () => addEndpoint(appId),
    addEvent: () => addEvent(appId),
    addDelivery,
    addAttempt: async (deliveryId, a) => {
      await pool.query(
        `INSERT INTO attempts (id, delivery_id, attempt_number, started_at, duration_ms,
           http_status, response_snippet, error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          idToUuid(a.id),
          idToUuid(deliveryId),
          a.attemptNumber,
          a.startedAt,
          a.durationMs,
          a.httpStatus,
          a.responseSnippet,
          a.error,
        ],
      );
    },
  };
});

/** Loại của mọi nút trong cây kế hoạch, duyệt theo chiều sâu. */
function nodeTypes(node: PlanNode): string[] {
  return [node['Node Type'], ...(node.Plans ?? []).flatMap(nodeTypes)];
}

describe('PostgresDeliveryQueryStore plan', () => {
  // DC6: hồi quy cho quyết định #1 của lát 7. Ai đó viết gọn câu "chỉ endpoint_id" thành một câu
  // thì Postgres phải sắp xếp (nút Sort) hoặc quét cả bảng; 4 nhánh trên chỉ mục thì không cần.
  // Tắt seq scan để kết quả không phụ thuộc bảng nhỏ hay lớn trong test.
  it('DC6: listing by endpoint with a cursor reads index order: no Seq Scan, no Sort', async () => {
    await pool.query('TRUNCATE apps CASCADE');
    const appId = await createApp();
    const endpointId = await addEndpoint(appId);
    const first = await addDelivery({ endpointId, status: 'succeeded' });
    await addDelivery({ endpointId, status: 'failed' });

    const store = new PostgresDeliveryQueryStore(pool);
    const spy = vi.spyOn(pool, 'query');
    await store.list({ endpointId, after: first, limit: 21 });
    const lastCall: unknown[] = spy.mock.calls.at(-1) ?? [];
    const [text, values] = lastCall as [string, unknown[]];
    spy.mockRestore();

    const client = await pool.connect();
    try {
      await client.query('SET enable_seqscan = off');
      const { rows } = await client.query<{
        'QUERY PLAN': [{ Plan: PlanNode }];
      }>(`EXPLAIN (FORMAT JSON) ${text}`, values);
      const types = nodeTypes(rows[0]!['QUERY PLAN'][0].Plan);
      expect(types).toContain('Merge Append');
      expect(types).not.toContain('Seq Scan');
      expect(types).not.toContain('Sort');
    } finally {
      await client.query('RESET enable_seqscan');
      client.release();
    }
  });
});
