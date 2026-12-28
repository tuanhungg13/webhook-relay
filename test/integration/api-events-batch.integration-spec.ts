import request from 'supertest';
import { auth, useEndpointApi } from './endpoint-api-harness.js';

/** Kết quả của một sự kiện trong lô, như API trả về. */
interface BatchItem {
  status: string;
  id?: string;
  created_at?: string;
  error?: { code: string; details?: { field: string; message: string }[] };
}

/** Một sự kiện hợp lệ, ghi đè được từng trường. */
const event = (overrides: Record<string, unknown> = {}) => ({
  customer_id: 'cus_1',
  type: 'order.created',
  payload: { order_id: 'o1' },
  ...overrides,
});

describe('POST /v1/events/batch on real Postgres (API-22)', () => {
  const api = useEndpointApi();

  /** Gửi `body` bằng key A. */
  const post = (body: object) =>
    request(api.server())
      .post('/v1/events/batch')
      .set(auth(api.keyA))
      .send(body);

  it('BA1: answers each event in order; a bad one fails alone and the others are stored', async () => {
    const response = await post({
      events: [
        event({ idempotency_key: 'k1', payload: { n: 1 } }),
        event({ customer_id: 'có dấu' }),
        event({ payload: { n: 2 } }),
        event({ idempotency_key: 'k1', payload: { n: 1 } }),
        event({ idempotency_key: 'k1', payload: { n: 99 } }),
        event({ payload: { big: 2 ** 60 } }),
        'not an event',
      ],
    }).expect(202);

    const { data } = response.body as { data: BatchItem[] };
    expect(data.map((item) => item.error?.code ?? item.status)).toEqual([
      'created',
      'validation_failed',
      'created',
      'duplicate',
      'idempotency_conflict',
      'validation_failed',
      'validation_failed',
    ]);
    expect(data[3]).toEqual({ ...data[0], status: 'duplicate' });
    expect(data[1]!.error?.details).toEqual([
      { field: 'customer_id', message: expect.any(String) },
    ]);
    expect(data[5]!.error?.details?.[0]?.field).toBe('payload.big');

    for (const index of [0, 2]) {
      const stored = await request(api.server())
        .get(`/v1/events/${data[index]!.id}`)
        .set(auth(api.keyA))
        .expect(200);
      expect(stored.body).toMatchObject({
        created_at: data[index]!.created_at,
        payload: { n: index === 0 ? 1 : 2 },
      });
    }
  });

  it('BA2: an event of the batch belongs to the app of the key (API-04)', async () => {
    const response = await post({ events: [event()] }).expect(202);
    await request(api.server())
      .get(`/v1/events/${response.body.data[0].id}`)
      .set(auth(api.keyB))
      .expect(404);
  });

  it.each([
    ['no events field', {}],
    ['an empty list', { events: [] }],
    ['more than 100 events', { events: Array(101).fill(1) }],
    ['a list that is not a list', { events: event() }],
  ])('BA3: %s → 422', async (_, body) => {
    const response = await post(body).expect(422);
    expect(response.body.error.code).toBe('validation_failed');
    expect(response.body.error.details[0].field).toBe('events');
  });

  it('BA4: needs a key', async () => {
    await request(api.server())
      .post('/v1/events/batch')
      .send({ events: [event()] })
      .expect(401);
  });
});
