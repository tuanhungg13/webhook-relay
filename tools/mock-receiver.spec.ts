import type { AddressInfo } from 'node:net';
import { Webhook } from 'standardwebhooks';
import {
  createMockReceiver,
  type ReceiverProgress,
  type ReceiverStats,
} from './mock-receiver.js';

/** Hai secret hợp lệ khác nhau (32 byte), dựng cố định để test dễ đọc. */
const SECRET_A = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
const SECRET_B = `whsec_${Buffer.alloc(32, 2).toString('base64')}`;
/** Body webhook có ký tự nhiều byte, để bắt lỗi đọc body sai mã. */
const BODY = '{"type":"order.created","data":{"text":"đơn hàng 🚚"}}';
/** Mốc giờ cũ hơn dung sai 5 phút của Standard Webhooks. */
const STALE_MS = 6 * 60_000;

describe('mock receiver', () => {
  let server: ReturnType<typeof createMockReceiver>;
  let base: string;

  beforeEach(async () => {
    server = createMockReceiver();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /** Đăng ký secret của một đường dẫn, trả về mã HTTP. */
  async function register(path: string, secret: string): Promise<number> {
    const response = await fetch(`${base}/_control/secrets`, {
      method: 'PUT',
      body: JSON.stringify({ path, secret }),
    });
    return response.status;
  }

  /** Ký bằng thư viện chính thức rồi gửi tới `path`; `sentBody` khác `BODY` là body bị sửa trên đường. */
  async function send(
    path: string,
    options: { secrets: string[]; id?: string; at?: Date; sentBody?: string },
  ): Promise<number> {
    const { secrets, id = 'evt_1', at = new Date(), sentBody = BODY } = options;
    const response = await fetch(base + path, {
      method: 'POST',
      headers: {
        'webhook-id': id,
        'webhook-timestamp': String(Math.floor(at.getTime() / 1000)),
        'webhook-signature': secrets
          .map((secret) => new Webhook(secret).sign(id, at, BODY))
          .join(' '),
      },
      body: sentBody,
    });
    return response.status;
  }

  /** Thống kê hiện tại của mọi đường dẫn. */
  async function stats(): Promise<ReceiverStats> {
    const response = await fetch(`${base}/_control/stats`);
    return (await response.json()) as ReceiverStats;
  }

  it('M1: the path decides the answer to a correctly signed webhook', async () => {
    await register('/ok?ep=1', SECRET_A);
    await register('/status/500?ep=2', SECRET_A);

    expect(await send('/ok?ep=1', { secrets: [SECRET_A] })).toBe(200);
    expect(await send('/status/500?ep=2', { secrets: [SECRET_A] })).toBe(500);
    expect(await stats()).toMatchObject({
      '/ok?ep=1': { received: 1, duplicates: 0, bad_signature: 0 },
      '/status/500?ep=2': { received: 1, duplicates: 0, bad_signature: 0 },
    });
  });

  it.each([
    ['another secret', { secrets: [SECRET_B] }],
    ['a changed body', { secrets: [SECRET_A], sentBody: `${BODY} ` }],
    [
      'an old timestamp',
      { secrets: [SECRET_A], at: new Date(Date.now() - STALE_MS) },
    ],
    ['no signature', { secrets: [] }],
  ])('M2: %s → 401, counted but not received', async (_, options) => {
    await register('/ok', SECRET_A);

    expect(await send('/ok', options)).toBe(401);
    expect(await stats()).toEqual({
      '/ok': {
        received: 0,
        duplicates: 0,
        bad_signature: 1,
        received_at: {},
      },
    });
  });

  it('M2b: a path without a registered secret → 401', async () => {
    expect(await send('/ok', { secrets: [SECRET_A] })).toBe(401);
    expect(await stats()).toMatchObject({ '/ok': { bad_signature: 1 } });
  });

  it('M3: the secret of one path does not work for another query of that path', async () => {
    await register('/ok?ep=1', SECRET_A);
    await register('/ok?ep=2', SECRET_B);

    expect(await send('/ok?ep=2', { secrets: [SECRET_A] })).toBe(401);
  });

  it('M4: the same webhook-id twice is one webhook received twice', async () => {
    await register('/ok', SECRET_A);
    await send('/ok', { secrets: [SECRET_A] });
    await send('/ok', { secrets: [SECRET_A] });
    await send('/ok', { secrets: [SECRET_A], id: 'evt_2' });

    const seen = (await stats())['/ok']!;
    expect(seen).toMatchObject({ received: 3, duplicates: 1 });
    expect(seen.received_at['evt_1']).toHaveLength(2);
    expect(seen.received_at['evt_2']).toEqual([
      expect.stringMatching(/^\d{4}-.*Z$/),
    ]);
  });

  it('M5: accepts two signatures while a secret is being rotated (SEC-22)', async () => {
    await register('/ok', SECRET_A);
    expect(await send('/ok', { secrets: [SECRET_B, SECRET_A] })).toBe(200);
  });

  it('M6: a bad control request → 400 and the receiver keeps running', async () => {
    expect(await register('/ok', 'whsec_')).toBe(400);
    const notJson = await fetch(`${base}/_control/secrets`, {
      method: 'PUT',
      body: '{',
    });
    expect(notJson.status).toBe(400);
    expect(await register('/ok', SECRET_A)).toBe(204);
  });

  it('M7: a signed webhook to an unknown path → 404', async () => {
    await register('/nope', SECRET_A);
    expect(await send('/nope', { secrets: [SECRET_A] })).toBe(404);
  });

  it('M8: progress counts each webhook once, across all paths, and only verified ones', async () => {
    await register('/ok?ep=1', SECRET_A);
    await register('/ok?ep=2', SECRET_A);
    await send('/ok?ep=1', { secrets: [SECRET_A] });
    await send('/ok?ep=1', { secrets: [SECRET_A] });
    await send('/ok?ep=2', { secrets: [SECRET_A] });
    await send('/ok?ep=2', { secrets: [SECRET_B], id: 'evt_2' });

    const response = await fetch(`${base}/_control/progress`);
    const progress = (await response.json()) as ReceiverProgress;
    expect(progress.received).toBe(2);
    expect(progress.busy).toBeGreaterThanOrEqual(0);
    expect(progress.busy).toBeLessThanOrEqual(1);
  });
});
