import type { Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import request from 'supertest';
import { auth, useEndpointApi } from './endpoint-api-harness.js';

/** Đủ 8 request nhỏ cùng lúc (mỗi request tính ít nhất 8 KiB), nên mỗi app được 4. */
const EIGHT_REQUESTS = 8 * 8 * 1024;

describe('capacity shared between apps (BP-04)', () => {
  const api = useEndpointApi({ maxInFlightBodyBytes: EIGHT_REQUESTS });
  const sockets: net.Socket[] = [];

  afterAll(() => {
    sockets.forEach((socket) => socket.destroy());
  });

  /** Mở một request của `key` gửi dở body: chiếm một chỗ tới khi socket đóng. */
  async function occupy(server: Server, key: string): Promise<void> {
    const { port } = server.address() as AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    sockets.push(socket);
    socket.on('error', () => undefined);
    await new Promise<void>((ok) => socket.once('connect', () => ok()));
    socket.write(
      `POST /v1/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\nContent-Length: 100\r\n\r\n{`,
    );
  }

  /** Gửi một sự kiện hợp lệ bằng `key`, trả về `[mã HTTP, mã lỗi]`. */
  async function send(key: string): Promise<[number, string | undefined]> {
    const response = await request(api.server())
      .post('/v1/events')
      .set(auth(key))
      .send({ customer_id: 'c1', type: 'order.created', payload: {} });
    return [response.status, response.body.error?.code];
  }

  it('an app that fills its half is told to wait, another app still gets in', async () => {
    const server = api.server() as Server;
    if (!server.listening) {
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    }
    expect(await send(api.keyA)).toEqual([202, undefined]);

    await Promise.all([1, 2, 3, 4].map(() => occupy(server, api.keyA)));
    // Bốn request kia phải qua bước kiểm key rồi mới tính vào phần của app A.
    await expect
      .poll(() => send(api.keyA), { timeout: 3_000 })
      .toEqual([429, 'too_many_requests']);
    expect(await send(api.keyB)).toEqual([202, undefined]);
  });
});
