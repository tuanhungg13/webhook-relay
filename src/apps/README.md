# apps — điểm khởi động

Mỗi tiến trình một thư mục: `api`, `relay`, `dispatcher`, `worker`, `reconciler`, `admin`, `migrate`; sau này `scheduler`.
Đây là nơi **duy nhất** ghép adapter vào use case.

- Được import mọi khu vực; một tiến trình không import tiến trình khác.
- `<tiến trình>/config.ts`: biến môi trường riêng của tiến trình đó, ghép từ các mảnh ở `platform/config.ts`.
- File ở gốc `src/apps/` là helper khởi động dùng chung cho các tiến trình (vd `nest-logger.ts`).

Chi tiết: `spec/15-code-architecture.md`.
