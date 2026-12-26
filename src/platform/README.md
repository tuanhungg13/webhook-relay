# platform — hạ tầng kỹ thuật dùng chung

Bộ đọc cấu hình (kiểm tra lúc khởi động) và phần cấu hình dùng chung, logger JSON, vòng đời tiến trình (dừng êm, lỗi không bắt được), vòng đọc hàng đợi (`queue-consumer.ts`), vòng hẹn giờ (`polling-loop.ts`), số chỗ chạy song song (`job-slots.ts`) và bộ gom lô (`micro-batcher.ts`) dùng chung, chờ tăng dần khi phụ thuộc chết (`outage.ts`); telemetry ở giai đoạn 4.

- Không chứa luật nghiệp vụ; không import khu vực nào khác; không dùng NestJS.
- Biến môi trường riêng của một tiến trình thì nằm ở `apps/<tiến trình>/config.ts` (D-26).
- Ngoại lệ `http/` (D-20): hạ tầng HTTP dùng chung (`ApiError`, `@CurrentApp()`); được dùng NestJS và `import type` từ `core`, không chứa nghiệp vụ.

Chi tiết: `spec/15-code-architecture.md`.
