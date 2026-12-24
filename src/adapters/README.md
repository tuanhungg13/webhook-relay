# adapters — hiện thực port, gom theo công nghệ

`postgres`, `redis`, `http-sender` (và `kafka` ở giai đoạn 6).

- Chỉ được import `core`, `platform` và `import type` từ `*.port.ts`, `*.contract.ts` của features.
- `postgres/<module>/` chỉ viết SQL lên bảng của module đó, kể cả `SELECT` và `JOIN` (ARCH-16); không import thư mục module khác. File ở gốc `postgres/` (pool, transaction, migration) dùng chung và không biết module nào.
- Thêm bảng mới thì khai chủ sở hữu trong `test/architecture/table-ownership.spec.ts`.
- Không import adapter của công nghệ khác, không import apps, không dùng NestJS.
- Mỗi port có một bộ contract test chạy với mọi adapter của nó (ARCH-21).

Chi tiết: `spec/15-code-architecture.md`.
