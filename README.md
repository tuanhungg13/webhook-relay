# Webhook Relay

Hệ thống trung gian nhận sự kiện và gửi webhook tin cậy (at-least-once, retry, DLQ, rate limit, circuit breaker, observability). Dự án học tập.

- Spec: [`spec/00-README.md`](spec/00-README.md)
- Kiến trúc mã nguồn: [`spec/15-code-architecture.md`](spec/15-code-architecture.md)

## Yêu cầu
Node.js ≥ 24.15, pnpm, Docker (có Compose).

## Chạy thử cả hệ thống

```sh
pnpm stack:up      # postgres, redis, migrate, api, relay, dispatcher, reconciler, 2 worker, mock receiver
pnpm acceptance    # gửi 1.000 sự kiện, đối chiếu hai bên, in PASS hoặc FAIL
```

- API ở `http://127.0.0.1:8080`. Tạo app và key: `docker compose -f deploy/compose.yaml exec api node dist/apps/admin/main.js app create --name ShopX`, rồi `... key issue --app <app_id>`.
- Mock receiver chỉ gọi được từ trong Compose, vd endpoint `http://mock-receiver:8081/ok?ep=1` hoặc `/status/500?ep=2`. Mọi địa chỉ nội bộ khác vẫn bị chặn (SSRF). Chưa đăng ký secret với nó thì webhook nhận `401`; cách đăng ký xem `tools/mock-receiver.ts`.
- Lịch retry trong Compose rút gọn còn `2s,4s,6s`; mặc định của `worker` vẫn là lịch thật (tới 10 giờ).
- `EVENTS=10000 pnpm acceptance` để chạy nhiều hơn. Mỗi lượt tạo một app mới và để lại dữ liệu trong database local.

## Đo tải

```sh
pnpm load                                      # 500, 1.000, … 5.000 sự kiện/giây, dừng ở mức đầu tiên không giữ được
RATES=1500,1500,1500 pnpm load                 # đo một mức ba lần, để biết số dao động bao nhiêu
ENDPOINTS=0 pnpm load                          # chỉ đo `api` nhận sự kiện, không gửi webhook
pnpm load:down                                 # xóa bản đo tải
```

- Chạy trên một bản hệ thống riêng (`deploy/compose.load.yaml`), mỗi lần bắt đầu từ database rỗng, không đụng dữ liệu dev.
- `KHÔNG HỢP LỆ` nghĩa là máy tạo tải hoặc mock receiver tự nghẽn, số đo không nói lên gì về hệ thống. `FAIL` là mất webhook hoặc sai chữ ký.
- Mọi thứ chạy chung một máy, nên số chỉ dùng để **so hai bản code trên cùng máy**.
- Trên PowerShell đặt biến trước: `$env:RATES='1500'; pnpm load`.

## Đường đi của một sự kiện

`api` lưu sự kiện và một dòng outbox → `relay` chuyển sang hàng đợi Redis → `dispatcher` tạo một delivery cho mỗi endpoint khớp → `worker` ký, gửi, hẹn gửi lại. `reconciler` tìm việc bị lạc (vd Redis mất dữ liệu) và đẩy lại. Postgres luôn là bản đúng; mất Redis chỉ làm chậm chứ không mất việc.

## Biến môi trường của `api` và công cụ có Postgres

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `DATABASE_URL` | bắt buộc | Chuỗi kết nối Postgres |
| `DB_POOL_SIZE` | `10` (`api`), `1` (`admin`, `migrate`) | Số kết nối tối đa của pool |
| `DB_STATEMENT_TIMEOUT` | `5s` | Postgres hủy câu lệnh chạy quá lâu (NODE-02); migration chạy lâu cần đặt lớn hơn |
| `DB_IDLE_TX_TIMEOUT` | `30s` | Postgres hủy transaction bỏ dở |
| `MAX_BODY_BYTES` | `262144` | Giới hạn body của `api` (chỉ `api`) |
| `MAX_IN_FLIGHT_BODY_BYTES` | `16777216` | Tổng body `api` xử lý cùng lúc; quá thì trả `429` kèm `Retry-After`. Mỗi App dùng tối đa một nửa |
| `APP_ENV` | bắt buộc với `api`: `development` / `test` / `production` | Môi trường chạy; `production` cấm `ALLOW_INSECURE_HTTP` (SEC-05) |
| `ALLOW_INSECURE_HTTP` | `false` | `true` cho phép URL endpoint dùng `http` và cổng 80 (chỉ dev/test; bật thì log `warn` lúc khởi động) |
| `ENDPOINTS_PER_CUSTOMER_MAX` | `20` | Số endpoint tối đa mỗi customer (API-30) |
| `SECRET_ROTATION_GRACE` | `24h` | Secret cũ còn hiệu lực bao lâu sau khi xoay (SEC-22) |
| `IDEMPOTENCY_TTL` | `24h` | Khóa idempotency của sự kiện có hiệu lực bao lâu; gửi lại cùng khóa sau đó tạo sự kiện mới (API-21). `api` và `reconciler` phải cùng giá trị |

`relay`, `dispatcher`, `reconciler` cần thêm `REDIS_URL` (vd `redis://:whr@localhost:6381`); các biến còn lại xem `src/apps/<tiến trình>/config.ts`.

## Lệnh

| Lệnh | Việc |
|---|---|
| `pnpm install` | Cài dependency |
| `APP_ENV=development DATABASE_URL=postgres://whr:whr@localhost:5432/whr pnpm start:dev` | Chạy tiến trình `api` ở chế độ watch (cần Postgres) |
| `pnpm build` · `APP_ENV=… DATABASE_URL=… pnpm start:prod` | Build và chạy bản build |
| `pnpm stack:up` · `pnpm acceptance` | Bật cả hệ thống bằng Docker · bật rồi chạy bài nghiệm thu |
| `pnpm load` · `pnpm load:down` | Dựng bản đo tải riêng rồi đo · xóa bản đó |
| `pnpm check` | Typecheck + lint + lint ranh giới kiến trúc + unit test (gồm test quyền sở hữu bảng) + e2e |
| `pnpm lint:arch` | Chỉ kiểm tra ranh giới import giữa các khu vực và module (ARCH-12, ARCH-20) |
| `pnpm db:up` · `pnpm db:down` | Bật riêng Postgres (cổng 5432) và Redis (cổng 6381) local · tắt mọi container của dự án (`deploy/compose.yaml`), dữ liệu giữ nguyên |
| `DATABASE_URL=postgres://whr:whr@localhost:5432/whr pnpm db:migrate` | Build rồi chạy migration |
| `pnpm test:integration` | Integration test trên Postgres và Redis thật (cần `pnpm db:up`) |
| `pnpm build` rồi `DATABASE_URL=… pnpm admin <lệnh>` | Công cụ quản trị: `app create --name`, `key issue --app`, `key revoke --key`, `id decode`, `id encode --kind` (chạy không tham số để xem cách dùng) |
| `pnpm db:schema` | Sinh lại `src/adapters/postgres/schema.sql` (ảnh chụp schema hiện tại) sau khi thêm migration |
