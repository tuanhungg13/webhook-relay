# features — mỗi chức năng một thư mục

`access`, `ingestion`, `endpoints`, `delivery`, `scheduling`, `reconciliation` (tạo khi bắt đầu làm chức năng đó).

Trong mỗi thư mục chức năng, tách theo vai trò. Chỉ có sáu thư mục này, tạo khi cần:
- `domain/` — luật riêng của module, hàm thuần (vd `retry-policy.ts`). Module khác cần kết quả của luật thì hỏi qua contract; không chuyển luật lên `core`, vì `core` không chứa nghiệp vụ (D-26).
- `use-cases/*.use-case.ts` — một hành động của hệ thống; class TypeScript thuần, nhận port qua constructor. Test `*.use-case.spec.ts` đặt cạnh file nó kiểm.
- `ports/*.port.ts` — interface mà use case cần; bên dùng sở hữu interface. **Riêng tư**: chỉ module này và adapter của nó được import.
- `contract/*.contract.ts` — port nào muốn cho module khác dùng mới ghi ra đây. Chỉ chứa kiểu và interface, không có mã chạy.
- `http/` — cửa vào: controller, DTO (NestJS chỉ được xuất hiện ở đây, ARCH-11).
- `adapters/<công nghệ>/` — cửa ra: hiện thực port và contract của chính module này, vd `adapters/postgres/` viết SQL (D-25). Mỗi port có một bộ contract test chạy với mọi adapter của nó (ARCH-21).

Quy tắc:
- Đi một chiều (ARCH-06): `http/` → `use-cases/` → `ports/`, `domain/`. `domain/` chỉ import `core`.
- `domain/`, `use-cases/`, `ports/`, `contract/` không biết HTTP, không dùng package npm, không tự gọi mạng, đọc file, đọc giờ hay biến môi trường.
- Controller chỉ gọi use case; use case không gọi use case khác (ARCH-07).
- Đọc delivery cho App phải qua `OwnedDeliveries`, nơi quyền được kiểm (ARCH-18).
- Chỉ import `core` và `platform`; không import apps.
- `use-cases/`, `ports/`, `contract/`, `http/` không import `adapters/`, **kể cả của chính module**; chỉ `apps` ghép adapter vào use case (ARCH-01).
- `adapters/` chỉ `import type` từ `*.port.ts`, `*.contract.ts`, được dùng `domain/` của chính module, và được dùng phần chung cùng công nghệ ở `src/adapters/`.
- Không import module khác, trừ `import type` từ contract đã khai báo (ARCH-12): `delivery → endpoints`, `delivery → ingestion`. Module nào được dùng contract nào khai ở bảng `CONTRACT_CONSUMERS` trong `.dependency-cruiser.cjs`, không có tên thì bị cấm. Thêm tên mới thì ghi quyết định vào `spec/02-decisions.md`; không được tạo vòng.
- Mỗi module tự quản lý bảng của mình (ARCH-16): chỉ `adapters/postgres/` của nó viết SQL lên bảng đó, kể cả `SELECT` và `JOIN`. Thêm bảng mới thì khai chủ sở hữu trong `test/architecture/table-ownership.spec.ts`. Cần dữ liệu của module khác thì thêm hàm vào contract của **module sở hữu**, không viết SQL lên bảng của họ.

Chi tiết: `spec/15-code-architecture.md`.
