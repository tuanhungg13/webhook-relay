import { execFileSync } from 'node:child_process';

/**
 * Phần nói chuyện với hệ thống mà các công cụ (`acceptance.ts`, `load.ts`) cùng dùng: tạo App, gọi API, đăng
 * ký endpoint. Đứng ngoài hệ thống như một App thật, không import `src/` (D-27).
 */

/** Hạn chờ mỗi request HTTP: hệ thống treo thì công cụ phải báo lỗi chứ không treo theo (NODE-02). */
export const HTTP_TIMEOUT_MS = 10_000;
/** Số việc `mapParallel` chạy cùng lúc. */
const PARALLEL = 50;

/** Gọi API bằng key của App; mã lỗi thì ném, kèm nội dung lỗi API trả về. */
export type CallApi = <T>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<T>;

/** App vừa tạo. */
export interface TestApp {
  appId: string;
  /** API key, chỉ để gắn vào request; không bao giờ in ra. */
  key: string;
  call: CallApi;
}

/** Đọc biến môi trường bắt buộc; thiếu thì ném lỗi nêu tên biến. */
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** Chờ `ms` mili giây. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Chạy `run` cho mọi phần tử, tối đa `PARALLEL` việc cùng lúc; kết quả giữ đúng thứ tự. */
export async function mapParallel<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  // Mọi "người làm" dùng chung một iterator nên mỗi phần tử chỉ được lấy một lần.
  const queue = items.entries();
  const work = async () => {
    for (const [index, item] of queue) results[index] = await run(item);
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  return results;
}

/** Chạy công cụ quản trị của dự án và đọc dòng JSON nó in ra. */
function admin(...args: string[]): Record<string, string> {
  const output = execFileSync(
    process.execPath,
    ['dist/apps/admin/main.js', ...args],
    { encoding: 'utf8' },
  );
  return JSON.parse(output) as Record<string, string>;
}

/** Tạo App mới tên `name` cùng key, nên các lượt chạy không lẫn dữ liệu của nhau. */
export function createApp(apiUrl: string, name: string): TestApp {
  const appId = admin('app', 'create', '--name', name).app_id!;
  const key = admin('key', 'issue', '--app', appId).api_key!;

  const call: CallApi = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await fetch(apiUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${method} ${path}: ${response.status} ${text}`);
    }
    return JSON.parse(text) as T;
  };
  return { appId, key, call };
}

/**
 * Tạo một endpoint trỏ tới `path` của mock receiver và đăng ký secret của nó ở đó; trả về ID endpoint. Mỗi
 * endpoint phải có đường dẫn riêng (vd khác query `ep`), vì mỗi endpoint một secret (MCK-01).
 */
export async function registerEndpoint(
  call: CallApi,
  target: {
    customerId: string;
    receiverUrl: string;
    path: string;
    eventType: string;
  },
): Promise<string> {
  const { customerId, receiverUrl, path, eventType } = target;
  const { id, secret } = await call<{ id: string; secret: string }>(
    'POST',
    '/v1/endpoints',
    {
      customer_id: customerId,
      url: receiverUrl + path,
      event_types: [eventType],
    },
  );
  const registered = await fetch(`${receiverUrl}/_control/secrets`, {
    method: 'PUT',
    body: JSON.stringify({ path, secret }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!registered.ok) throw new Error('mock receiver refused a secret');
  return id;
}
