import net from 'node:net';
import {
  createRedis,
  type Redis,
  whenReady,
} from '../../src/adapters/redis/client.js';
import { createLogger } from '../../src/platform/logger.js';

/** Redis của `pnpm db:up`. */
const DEFAULT_ADMIN_URL = 'redis://:whr@localhost:6381';
/** Số database logic của Redis trong Compose (`--databases`); số 0 chỉ dùng để cấp số. */
const DATABASES = 512;
/** Khóa đếm ở database 0, để mỗi lượt gọi được một số khác nhau dù các file test chạy song song. */
const COUNTER_KEY = 'whr-test:next-database';

/** Logger im lặng cho các kết nối của test. */
const logger = createLogger({ mode: 'test', level: 'silent' });

/** Một database Redis dành riêng cho một file test. */
export interface TestRedis {
  url: string;
  redis: Redis;
  /** Mở thêm một kết nối tới cùng database; tự đóng khi `close`. */
  connect: (options?: {
    url?: string;
    commandTimeoutMs?: number;
  }) => Promise<Redis>;
  close: () => void;
}

/** Chờ client nối xong; quá 5 giây thì báo quên `pnpm db:up`. */
async function ready(redis: Redis): Promise<Redis> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('Redis is not reachable, run `pnpm db:up` first')),
      5_000,
    );
  });
  try {
    await Promise.race([whenReady(redis), timeout]);
  } finally {
    clearTimeout(timer);
  }
  return redis;
}

/** Cấp một database Redis rỗng trên Redis thật (TST-02), không file test nào khác đang dùng. */
export async function createTestRedis(): Promise<TestRedis> {
  const adminUrl = process.env.TEST_REDIS_ADMIN_URL ?? DEFAULT_ADMIN_URL;
  const admin = await ready(createRedis({ REDIS_URL: adminUrl }, logger));
  const ticket = await admin.incr(COUNTER_KEY);
  admin.destroy();

  const url = `${adminUrl}/${1 + (ticket % (DATABASES - 1))}`;
  const opened: Redis[] = [];
  const connect: TestRedis['connect'] = async (options = {}) => {
    const redis = createRedis(
      {
        REDIS_URL: options.url ?? url,
        commandTimeoutMs: options.commandTimeoutMs,
      },
      logger,
    );
    opened.push(redis);
    return ready(redis);
  };
  const redis = await connect();
  await redis.flushDb();
  return {
    url,
    redis,
    connect,
    close: () => opened.forEach((client) => client.destroy()),
  };
}

/**
 * Đứng giữa client và Redis thật. `freeze` làm Redis "treo im lặng": kết nối vẫn mở nhưng không gói tin nào
 * đi qua, đúng kiểu sự cố mà chỉ hạn chờ mới phát hiện được. `thaw` cho chạy tiếp.
 */
export async function createFreezableProxy(targetUrl: string) {
  const target = new URL(targetUrl);
  const sockets = new Set<net.Socket>();
  let frozen = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => sockets.delete(socket));
    }
    client.pipe(upstream);
    upstream.pipe(client);
    if (frozen) [client, upstream].forEach((socket) => socket.pause());
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const proxied = new URL(targetUrl);
  proxied.hostname = '127.0.0.1';
  proxied.port = String((server.address() as net.AddressInfo).port);
  return {
    url: proxied.toString(),
    freeze: () => {
      frozen = true;
      sockets.forEach((socket) => socket.pause());
    },
    thaw: () => {
      frozen = false;
      sockets.forEach((socket) => socket.resume());
    },
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
