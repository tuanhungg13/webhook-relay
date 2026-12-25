import { randomBytes } from 'node:crypto';
import pg from 'pg';

const DEFAULT_ADMIN_URL = 'postgres://whr:whr@localhost:5432/whr';

/**
 * Tạo một database tạm trên Postgres thật (TST-02, cần `pnpm db:up`). Mỗi file test một database
 * riêng nên không bao giờ thấy dữ liệu của nhau.
 *
 * Gọi `drop` sau khi đã đóng mọi pool. `pool.end()` của `pg` báo xong khi mới RA LỆNH đóng, kết nối
 * có thể còn sống thêm một lúc. Vì vậy `drop` không dùng `WITH (FORCE)`: lệnh đó giết luôn các kết nối
 * đang đóng dở và `pg` ném lỗi 57P01 không ai bắt (đã làm CI đỏ dù mọi test đều qua). Lệnh thường thì
 * Postgres tự đợi tối đa 5 giây; quá hạn nó báo lỗi, tức là có test quên đóng kết nối.
 */
export async function createTestDatabase(): Promise<{
  name: string;
  url: string;
  drop: () => Promise<void>;
}> {
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL;
  const name = `whr_test_${randomBytes(6).toString('hex')}`;
  await withAdminClient(adminUrl, (client) =>
    client.query(`CREATE DATABASE ${name}`),
  );

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    drop: () =>
      withAdminClient(adminUrl, (client) =>
        client.query(`DROP DATABASE IF EXISTS ${name}`),
      ),
  };
}

async function withAdminClient(
  adminUrl: string,
  run: (client: pg.Client) => Promise<unknown>,
): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await run(client);
  } finally {
    await client.end();
  }
}
