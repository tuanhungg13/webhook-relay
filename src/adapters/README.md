# adapters — hạ tầng nhiều module cùng dùng

- `postgres/` — pool, transaction, gom lô câu SQL (`batching.ts`, D-32), phân loại lỗi, migration, ảnh chụp schema.
- `redis/` — kết nối (hạn chờ, tự nối lại), đẩy và đọc tin của Redis Stream. Tên hàng đợi nằm ở module sở hữu nó.
- `dns/` — phân giải tên miền (`api` dùng khi đăng ký endpoint, `worker` dùng khi gửi).

Adapter chỉ một module dùng thì **không** nằm ở đây mà ở `features/<module>/adapters/<công nghệ>/` (D-25).

- Không biết module nào: không import `features` hay `apps`, không viết SQL lên bảng của module.
- Không import adapter của công nghệ khác, không dùng NestJS.

Chi tiết: `spec/15-code-architecture.md`.
