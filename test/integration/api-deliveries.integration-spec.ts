import request from 'supertest';
import { PostgresDeliveryStore } from '../../src/features/delivery/adapters/postgres/delivery-store.js';
import { PostgresEndpointContracts } from '../../src/features/endpoints/adapters/postgres/endpoint-contracts.js';
import { PostgresEventContracts } from '../../src/features/ingestion/adapters/postgres/event-contracts.js';
import type {
  SendOutcome,
  WebhookSender,
} from '../../src/features/delivery/ports/webhook-sender.port.js';
import { Deliver } from '../../src/features/delivery/use-cases/deliver.use-case.js';
import { idToUuid, parseId } from '../../src/core/id.js';
import { systemClock } from '../../src/platform/clock.js';
import { createLogger } from '../../src/platform/logger.js';
import { fanOutPendingEvents } from '../support/fan-out.js';
import { auth, useEndpointApi } from './endpoint-api-harness.js';

/** Số delivery của ca lật trang H4 (KB4 của lát 7). */
const MANY_DELIVERIES = 1_000;

/** Bộ gửi giả trả lần lượt các kết quả trong `outcomes`, không mở kết nối mạng nào. */
function scriptedSender(outcomes: SendOutcome[]): WebhookSender {
  let next = 0;
  return {
    send: () => {
      const outcome = outcomes[next++];
      if (!outcome) throw new Error('no more scripted outcomes');
      return Promise.resolve(outcome);
    },
  };
}

describe('deliveries API on real Postgres', () => {
  const api = useEndpointApi();

  /** `GET path` bằng key `key` (mặc định app A). */
  function get(path: string, key = api.keyA) {
    return request(api.server()).get(path).set(auth(key));
  }

  /** Tạo endpoint cho `customer` bằng key `key`, gửi một sự kiện và fan-out; trả ID endpoint và sự kiện. */
  async function endpointWithEvent(customer: string, key = api.keyA) {
    const endpoint = await api.create(customer, key);
    const event = await request(api.server())
      .post('/v1/events')
      .set(auth(key))
      .send({
        customer_id: customer,
        type: 'order.created',
        payload: { order_id: 'o1' },
      })
      .expect(202);
    await fanOutPendingEvents(api.pool());
    return { endpointId: endpoint.id, eventId: event.body.id as string };
  }

  /**
   * Chạy worker thật (store Postgres + use case `Deliver`) trên mọi delivery đến hạn, mỗi vòng
   * một lần gửi, cho tới khi bộ gửi giả hết kết quả. Lịch retry 0 ms để lần sau đến hạn ngay.
   */
  async function runWorker(outcomes: SendOutcome[]) {
    const store = new PostgresDeliveryStore(api.pool());
    const deliver = new Deliver(
      {
        store,
        events: new PostgresEventContracts(api.pool()),
        endpoints: new PostgresEndpointContracts(api.pool()),
        sender: scriptedSender(outcomes),
        clock: systemClock,
      },
      {
        userAgent: 'WebhookRelay/test',
        retryDelaysMs: [0],
        logger: createLogger({ mode: 'test', level: 'silent' }),
        random: () => 0,
      },
    );
    for (let round = 0; round < outcomes.length; round++) {
      // "Bây giờ" lệch về tương lai để lần retry vừa hẹn chắc chắn đã đến hạn.
      const now = new Date(Date.now() + 60_000);
      const claims = await store.claimDue({
        now,
        leaseUntil: new Date(now.getTime() + 30_000),
        limit: 1,
      });
      for (const claim of claims) await deliver.execute(claim);
    }
  }

  it('H1/H5: worker sends 500 then 200 → list by event and detail show both attempts', async () => {
    const { endpointId, eventId } = await endpointWithEvent('cus_h1');
    const pending = await get(`/v1/deliveries?event_id=${eventId}`).expect(200);
    expect(pending.body.data).toHaveLength(1);
    expect(pending.body.data[0]).toMatchObject({
      endpoint_id: endpointId,
      event_id: eventId,
      status: 'pending',
      attempt_count: 0,
    });
    expect(pending.body.data[0].next_attempt_at).toEqual(expect.any(String));

    await runWorker([
      { status: 'http_status', httpStatus: 500, snippet: 'oops' },
      { status: 'ok', httpStatus: 200, snippet: 'ok' },
    ]);

    const list = await get(`/v1/deliveries?endpoint_id=${endpointId}`).expect(
      200,
    );
    expect(list.body.next_cursor).toBeNull();
    const id = list.body.data[0].id as string;
    expect(id).toMatch(/^del_/);

    const detail = await get(`/v1/deliveries/${id}`).expect(200);
    expect(detail.body).toMatchObject({
      id,
      event_id: eventId,
      endpoint_id: endpointId,
      status: 'succeeded',
      failed_reason: null,
      attempt_count: 2,
      next_attempt_at: null,
      last_error: null,
    });
    expect(detail.body).not.toHaveProperty('lease_token');
    expect(detail.body.attempts).toEqual([
      expect.objectContaining({
        attempt_number: 1,
        http_status: 500,
        response_snippet: 'oops',
        error: null,
      }),
      expect.objectContaining({
        attempt_number: 2,
        http_status: 200,
        response_snippet: 'ok',
        error: null,
      }),
    ]);
    expect(detail.body.attempts[0].id).toMatch(/^att_/);
  });

  it.each([
    ['no endpoint_id nor event_id', '', 'endpoint_id'],
    ['status only', '?status=failed', 'endpoint_id'],
    ['unknown status', '?event_id=EVT&status=done', 'status'],
    ['unknown failed_reason', '?event_id=EVT&failed_reason=x', 'failed_reason'],
    ['endpoint_id with a wrong prefix', '?endpoint_id=EVT', 'endpoint_id'],
    ['malformed event_id', '?event_id=evt_123', 'event_id'],
    ['limit 0', '?event_id=EVT&limit=0', 'limit'],
    ['limit 101', '?event_id=EVT&limit=101', 'limit'],
    ['broken cursor', '?event_id=EVT&cursor=abc', 'cursor'],
  ])('H2: %s → 422 naming the field', async (_, query, field) => {
    const { eventId } = await endpointWithEvent('cus_h2');
    const response = await get(
      `/v1/deliveries${query.replaceAll('EVT', eventId)}`,
    ).expect(422);
    expect(response.body.error.code).toBe('validation_failed');
    expect(
      response.body.error.details.map((d: { field: string }) => d.field),
    ).toContain(field);
  });

  it("H3: another app's delivery is the same 404 as a missing or malformed id; its filters are empty; its cursor is 422", async () => {
    const theirs = await endpointWithEvent('cus_h3', api.keyB);
    const mine = await endpointWithEvent('cus_h3');
    const theirList = await get(
      `/v1/deliveries?event_id=${theirs.eventId}`,
      api.keyB,
    ).expect(200);
    const theirId = theirList.body.data[0].id as string;
    const missingId =
      theirId.slice(0, -1) + (theirId.endsWith('0') ? '1' : '0');

    const responses = await Promise.all(
      [theirId, missingId, 'del_bad', 'not-an-id'].map((id) =>
        get(`/v1/deliveries/${id}`).expect(404),
      ),
    );
    for (const response of responses) {
      expect(response.text).toBe(responses[0]!.text);
    }

    for (const query of [
      `endpoint_id=${theirs.endpointId}`,
      `event_id=${theirs.eventId}`,
    ]) {
      const response = await get(`/v1/deliveries?${query}`).expect(200);
      expect(response.body).toEqual({ data: [], next_cursor: null });
    }

    const theirCursor = Buffer.from(JSON.stringify({ id: theirId })).toString(
      'base64url',
    );
    const response = await get(
      `/v1/deliveries?endpoint_id=${mine.endpointId}&cursor=${theirCursor}`,
    ).expect(422);
    expect(response.body.error.details).toEqual([
      { field: 'cursor', message: 'invalid cursor' },
    ]);
  });

  it('H3b: deliveries of a deleted endpoint stay readable and listable (spec 04)', async () => {
    const { endpointId, eventId } = await endpointWithEvent('cus_h3b');
    await request(api.server())
      .delete(`/v1/endpoints/${endpointId}`)
      .set(auth(api.keyA))
      .expect(204);

    for (const query of [`endpoint_id=${endpointId}`, `event_id=${eventId}`]) {
      const list = await get(`/v1/deliveries?${query}`).expect(200);
      expect(list.body.data).toHaveLength(1);
      await get(`/v1/deliveries/${list.body.data[0].id}`).expect(200);
    }
  });

  it(`H4: ${MANY_DELIVERIES} deliveries in pages of 100, newest first, none missed or repeated`, async () => {
    const endpointId = (await api.create('cus_h4')).id;
    const endpointUuid = idToUuid(parseId('endpoint', endpointId)!);
    // Dựng nhanh bằng SQL: mỗi delivery một sự kiện riêng (UNIQUE (event_id, endpoint_id)),
    // thời gian tạo cách nhau 1 giây; trạng thái xoay vòng để trang cắt ngang các nhánh.
    // `uuidv7()` là hàm sinh UUIDv7 có sẵn của Postgres 18.
    await api.pool().query(
      `WITH ep AS (SELECT id, app_id FROM endpoints WHERE id = $2),
       ev AS (
         INSERT INTO events (id, app_id, customer_id, type, payload, created_at, dispatched_at)
         SELECT uuidv7(), ep.app_id, 'cus_h4', 'order.created', '{}',
           now() - make_interval(secs => i), now()
         FROM ep, generate_series(1, $1) AS i
         RETURNING id, created_at
       )
       INSERT INTO deliveries (id, event_id, endpoint_id, status, failed_reason, attempt_count,
         next_attempt_at, gate_blocked_count, created_at, updated_at)
       SELECT uuidv7(), ev.id, ep.id, s.status::delivery_status,
         CASE WHEN s.status = 'failed' THEN 'exhausted'::delivery_failed_reason END,
         0, ev.created_at, 0, ev.created_at, ev.created_at
       FROM ev, ep,
         LATERAL (SELECT (ARRAY['pending', 'succeeded', 'failed'])[
           1 + (extract(epoch FROM ev.created_at)::bigint % 3)] AS status) AS s`,
      [MANY_DELIVERIES, endpointUuid],
    );

    const seen: string[] = [];
    const createdAts: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `&cursor=${cursor}` : '';
      const page = await get(
        `/v1/deliveries?endpoint_id=${endpointId}&limit=100${query}`,
      ).expect(200);
      pages++;
      for (const d of page.body.data as { id: string; created_at: string }[]) {
        seen.push(d.id);
        createdAts.push(d.created_at);
      }
      cursor = page.body.next_cursor as string | null;
    } while (cursor);

    expect(pages).toBe(MANY_DELIVERIES / 100);
    expect(new Set(seen).size).toBe(MANY_DELIVERIES);
    expect([...createdAts].sort().reverse()).toEqual(createdAts);
  });
});
