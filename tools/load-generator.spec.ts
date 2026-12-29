import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type LoadTarget, sendOnSchedule } from './load-generator.js';

describe('sendOnSchedule', () => {
  let server: http.Server;
  let target: LoadTarget;
  /** Mã HTTP mà `api` giả trả về. */
  let status: number;
  /** Số sự kiện của từng request đã tới `api` giả. */
  let received: number[];

  beforeEach(async () => {
    status = 202;
    received = [];
    let id = 0;
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          events: unknown[];
        };
        received.push(body.events.length);
        const data = body.events.map(() => ({ id: `evt_${id++}` }));
        response.writeHead(status).end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const { port } = server.address() as AddressInfo;
    target = {
      app: { appId: 'app_1', key: 'key', call: () => Promise.reject() },
      apiUrl: `http://127.0.0.1:${port}`,
      receiverUrls: [],
      paths: [],
      batch: 10,
      endpoints: 1,
      agent: new http.Agent({ keepAlive: true }),
    };
  });

  afterEach(async () => {
    target.agent.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /** Lịch 200 sự kiện/giây trong 0,5 giây, bỏ 0,1 giây đầu: 10 request, tính 8. */
  function shortSchedule() {
    const startAt = Date.now() + 20;
    return {
      rate: 200,
      startAt,
      measureFrom: startAt + 100,
      endAt: startAt + 500,
    };
  }

  it('LG1: sends exactly the planned events and records when each was due', async () => {
    const schedule = shortSchedule();
    const log = await sendOnSchedule(target, schedule);

    expect(received).toEqual(Array.from({ length: 10 }, () => 10));
    expect(log.requests).toBe(8);
    expect(log.refused).toEqual({});
    const due = [...new Set(log.dueAt.values())].sort((a, b) => a - b);
    expect(due.map((at) => at - schedule.startAt)).toEqual([
      0, 50, 100, 150, 200, 250, 300, 350, 400, 450,
    ]);
  });

  it('LG2: a refused request is counted by status and its events are not expected anywhere', async () => {
    status = 429;
    const log = await sendOnSchedule(target, shortSchedule());
    expect(log.refused).toEqual({ '429': 10 });
    expect(log.dueAt.size).toBe(0);
    expect(log.answers).toEqual([]);
  });

  it('LG3: a generator that cannot keep up reports it, and still sends everything', async () => {
    const schedule = shortSchedule();
    // Chặn cả tiến trình 250 ms giữa lịch, như lúc máy tạo tải hết CPU.
    setTimeout(() => {
      const until = Date.now() + 250;
      while (Date.now() < until);
    }, 150);
    const log = await sendOnSchedule(target, schedule);
    expect(log.lateRequests).toBeGreaterThan(0);
    expect(received).toHaveLength(10);
  });
});
