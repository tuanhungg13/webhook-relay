import { z } from 'zod';

/** Dạng hợp lệ của thời lượng: số nguyên + đơn vị (ms, s, m, h). */
const DURATION_PATTERN = /^(\d+)(ms|s|m|h)$/;
/** Số mili giây của mỗi đơn vị thời lượng. */
const MS_PER_UNIT = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const;

/** Đổi chuỗi thời lượng như "100ms", "25s", "5m", "2h" ra số mili giây. Sai định dạng → ném lỗi. */
export function parseDurationMs(value: string): number {
  const match = DURATION_PATTERN.exec(value);
  if (!match) {
    throw new Error(
      `invalid duration "${value}" (expected e.g. 100ms, 25s, 5m, 2h)`,
    );
  }
  // match[1] là phần số, match[2] là đơn vị (hai nhóm trong ngoặc của DURATION_PATTERN).
  const unit = match[2] as keyof typeof MS_PER_UNIT;
  return Number(match[1]) * MS_PER_UNIT[unit];
}

/**
 * Tạo kiểu zod cho biến môi trường cần đổi từ chuỗi bằng `parse`. `parse` ném lỗi thì ghi nhận
 * thành một lỗi của zod (không ném ngay), để gom chung với lỗi của biến khác (DEP-10).
 */
export function fromText<T>(parse: (value: string) => T) {
  return z.string().transform((value, ctx) => {
    try {
      return parse(value);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message });
      return z.NEVER;
    }
  });
}

/** Kiểu zod cho biến môi trường dạng thời lượng: nhận chuỗi, đổi ra mili giây. */
export const duration = fromText(parseDurationMs);

/** Biến môi trường mà mọi tiến trình đều dùng; không đặt thì lấy giá trị mặc định. */
export const commonSchema = z.object({
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  SHUTDOWN_TIMEOUT: duration.default(parseDurationMs('25s')),
});

/** Số nguyên >= 1 đọc từ biến môi trường (chuỗi), không đặt thì lấy `fallback`. */
export const positiveInt = (fallback: number) =>
  z.coerce.number().int().min(1).default(fallback);

/**
 * Các biến kết nối Postgres dùng chung cho mọi tiến trình có database.
 * `defaultPoolSize` khác nhau theo tiến trình: api cần nhiều kết nối, CLI chỉ cần 1.
 * Timeout phía server giúp Postgres tự hủy câu lệnh chạy quá lâu (NODE-02).
 */
export function databaseFields(defaultPoolSize: number) {
  return {
    DATABASE_URL: z.url(),
    DB_POOL_SIZE: positiveInt(defaultPoolSize),
    DB_STATEMENT_TIMEOUT: duration.default(parseDurationMs('5s')),
    DB_IDLE_TX_TIMEOUT: duration.default(parseDurationMs('30s')),
  };
}

/** Biến kết nối Redis, dùng chung cho mọi tiến trình đọc hoặc ghi hàng đợi. */
export const redisFields = {
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
};

/** Mặc định của `STREAM_MAXLEN` (BP-03). */
const DEFAULT_STREAM_MAXLEN = 1_000_000;

/** Biến của các tiến trình đẩy tin vào hàng đợi: Redis và ngưỡng cắt bớt hàng đợi quá dài. */
export const queueWriterFields = {
  ...redisFields,
  STREAM_MAXLEN: positiveInt(DEFAULT_STREAM_MAXLEN),
};

/**
 * Kiểu zod cho biến bật/tắt: chỉ nhận đúng chuỗi `'true'` hoặc `'false'`.
 * Không dùng `z.coerce.boolean()` vì nó đổi mọi chuỗi khác rỗng, kể cả `"false"`, thành `true`.
 */
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

/** Dạng sơ bộ của một phần tử CIDR (`10.0.0.0/8`, `fd00::/8`); parse đầy đủ nằm ở `core/ip-policy`. */
const CIDR_ITEM_PATTERN = /^[0-9a-fA-F:.]+\/\d{1,3}$/;

/**
 * Kiểu zod cho `SSRF_ALLOWLIST`: danh sách CIDR cách nhau bởi dấu phẩy, giữ nguyên dạng chuỗi
 * (`platform` không import `core`; `apps` mới đổi ra `Cidr[]` và bắt phần tử sai tinh vi hơn).
 */
const cidrList = z
  .string()
  .default('')
  .refine(
    (value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '')
        .every((item) => CIDR_ITEM_PATTERN.test(item)),
    { message: 'must be a comma-separated list of CIDRs, e.g. 172.20.0.0/16' },
  );

/** Giá trị được phép của `APP_ENV`. */
const appEnv = z.enum(['development', 'test', 'production']);

/** Các biến mà luật SEC-05 đọc; api và worker đều có, luôn đi cùng `refineInsecureHttp`. */
export const insecureHttpFields = {
  APP_ENV: appEnv,
  ALLOW_INSECURE_HTTP: flag,
  SSRF_ALLOWLIST: cidrList,
};

/** Phần cấu hình mà luật SEC-05 đọc, sau khi đổi kiểu. */
interface InsecureHttpConfig {
  APP_ENV: z.infer<typeof appEnv>;
  ALLOW_INSECURE_HTTP: boolean;
  SSRF_ALLOWLIST: string;
}

/**
 * Gắn luật chéo SEC-05 vào `schema` (dùng chung cho api và worker): `APP_ENV=production` mà bật
 * `ALLOW_INSECURE_HTTP` hoặc đặt `SSRF_ALLOWLIST` khác rỗng thì từ chối khởi động.
 *
 * `when: () => true` bắt zod chạy luật này cả khi biến khác đã sai, để lỗi nằm chung một danh
 * sách (DEP-10); mặc định zod bỏ qua refine khi object đã có lỗi.
 */
export function refineInsecureHttp<S extends z.ZodType<InsecureHttpConfig>>(
  schema: S,
) {
  return schema
    .refine(
      (config) =>
        !(config.APP_ENV === 'production' && config.ALLOW_INSECURE_HTTP),
      {
        path: ['ALLOW_INSECURE_HTTP'],
        message: 'must not be true when APP_ENV is production (SEC-05)',
        when: () => true,
      },
    )
    .refine(
      (config) =>
        !(
          config.APP_ENV === 'production' && config.SSRF_ALLOWLIST.trim() !== ''
        ),
      {
        path: ['SSRF_ALLOWLIST'],
        message: 'must be empty when APP_ENV is production (SEC-05)',
        when: () => true,
      },
    );
}

/** Cấu hình của các tiến trình CLI cần Postgres (`migrate`, `admin`): pool mặc định 1 kết nối. */
const databaseSchema = commonSchema.extend(databaseFields(1));

/** Cấu hình của các tiến trình CLI, suy ra tự động từ schema ở trên. */
export type DatabaseConfig = z.infer<typeof databaseSchema>;

/**
 * Kiểm tra biến môi trường `env` theo `schema` và trả về cấu hình đã đổi kiểu.
 * Sai thì ném MỘT lỗi liệt kê TẤT CẢ biến sai cùng lúc, để sửa một lần là xong (DEP-10).
 */
export function loadConfig<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`invalid configuration:\n${problems}`);
  }
  return result.data;
}

/** Đọc và kiểm tra cấu hình của các tiến trình cần Postgres (`migrate`, `admin`). */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv): DatabaseConfig {
  return loadConfig(databaseSchema, env);
}
