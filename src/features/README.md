# features — mỗi chức năng một thư mục

`access`, `ingestion`, `endpoints`, `delivery`. Hẹn giờ và tự phục hồi không có module riêng: module nào tự lo dữ liệu và hàng đợi của module đó, `apps` chỉ gọi theo nhịp (D-29).

Trong mỗi thư mục chức năng, tách theo vai trò. Chỉ có sáu thư mục này, tạo khi cần:
- `domain/` — đối tượng nghiệp vụ của module (vd `endpoint.ts`: endpoint có những gì) và luật riêng của nó, hàm thuần (vd `retry-policy.ts`). Module khác cần kết quả của luật thì hỏi qua contract; không chuyển luật lên `core`, vì `core` không chứa nghiệp vụ (D-26).
- `use-cases/*.use-case.ts` — một hành động của hệ thống; class TypeScript thuần, nhận port qua constructor. Test `*.use-case.spec.ts` đặt cạnh file nó kiểm.
- `ports/*.port.ts` — interface mà use case cần, đặt ở đầu file, dưới nó là kiểu vào/ra của các hàm; bên dùng sở hữu interface. **Riêng tư**: chỉ module này và adapter của nó được import.
- `contract/*.contract.ts` — port nào muốn cho module khác dùng mới ghi ra đây. Chỉ chứa kiểu và interface, không có mã chạy.
- `http/` — cửa vào: controller, DTO (NestJS chỉ được xuất hiện ở đây, ARCH-11).
- `adapters/<công nghệ>/` — cửa ra: hiện thực port và contract của chính module này, vd `adapters/postgres/` viết SQL (D-25), `adapters/redis/` đẩy tin vào hàng đợi của module. Mỗi port có một bộ contract test chạy với mọi adapter của nó (ARCH-21).

Quy tắc:
- Đi một chiều (ARCH-06): `http/` → `use-cases/` → `ports/`, `domain/`. `domain/` chỉ import `core`.
- `domain/`, `use-cases/`, `ports/`, `contract/` không biết HTTP, không dùng package npm, không tự gọi mạng, đọc file, đọc giờ hay biến môi trường.
- `http/` không import `ports/`; controller chỉ gọi use case; use case không gọi use case khác (ARCH-07).
- Đọc delivery cho App phải qua `OwnedDeliveries`, nơi quyền được kiểm (ARCH-18). Port và contract không kiểm app thì khai file được dùng ở bảng `UNCHECKED_PORTS` trong `test/architecture/module-structure.spec.ts`.
- Chỉ import `core` và `platform`; không import apps.
- `use-cases/`, `ports/`, `contract/`, `http/` không import `adapters/`, **kể cả của chính module**; chỉ `apps` ghép adapter vào use case (ARCH-01).
- `adapters/` chỉ `import type` từ `*.port.ts`, `*.contract.ts`, được dùng `domain/` của chính module, và được dùng phần chung cùng công nghệ ở `src/adapters/`.
- Không import module khác, trừ `import type` từ contract đã khai báo (ARCH-12): `delivery → endpoints`, `delivery → ingestion`. Module nào được dùng contract nào khai ở bảng `CONTRACT_CONSUMERS` trong `.dependency-cruiser.cjs`, không có tên thì bị cấm. Thêm tên mới thì ghi quyết định vào `spec/02-decisions.md`; không được tạo vòng.
- Mỗi module tự quản lý bảng của mình (ARCH-16): chỉ `adapters/postgres/` của nó viết SQL lên bảng đó, kể cả `SELECT` và `JOIN`. Thêm bảng mới thì khai chủ sở hữu trong `test/architecture/table-ownership.spec.ts`. Cần dữ liệu của module khác thì thêm hàm vào contract của **module sở hữu**, không viết SQL lên bảng của họ.
- Hàng đợi và mọi khóa Redis cũng có một chủ (ARCH-26): chỉ `adapters/redis/` của module đó viết tên khóa. Thêm khóa mới thì khai chủ ở `test/architecture/redis-ownership.spec.ts`.

## Kiểu (interface, type) viết ở đâu (ARCH-25)

Mặc định viết **chung file với thứ sở hữu nó**. Chỉ tách ra `domain/` khi kiểu mô tả nghiệp vụ **và** nhiều tầng cùng dùng.

| Kiểu | Viết ở đâu | Ví dụ |
|---|---|---|
| Chỉ một file dùng | Ngay trong file đó, không export | `EndpointRow` |
| Đầu vào, kết quả của use case | Chung file use case; vài trường thì viết thẳng trong `execute(...)` | `CreateEndpointResult` |
| Đầu vào, kết quả của port | Chung file port, dưới interface chính | `ClaimedDelivery` |
| Đối tượng nghiệp vụ nhiều tầng dùng | `domain/<tên>.ts`, mỗi đối tượng một file, kèm danh sách trạng thái của nó | `Endpoint`, `DeliverySummary` |
| Cho module khác dùng | `contract/` | `EndpointTarget` |
| Dòng database; JSON trả ra | Trong adapter; `http/*.view.ts` | `DeliveryRow`; `EndpointView` |

- Không gom kiểu vào `types.ts` hay thư mục `interfaces/`: kiểu nằm xa nơi dùng thì đọc gì cũng phải mở thêm file.
- Interface có hàm thì tên nói vai trò (`EndpointTargetReader`), kiểu dữ liệu là danh từ số ít (`EndpointTarget`). Không đặt hai tên chỉ khác nhau chữ `s`, không đặt cùng một tên ở hai module.
- Hai nghĩa khác nhau thì hai tên: `previousAttempts` (trước lần gửi này) và `attemptCount` (đã tính lần này).
- Trường mà tên chưa nói đủ (đơn vị, tính từ đâu, khi nào null) thì comment ngay trên trường đó: rê chuột vào trường chỉ thấy comment của chính nó.
- Danh sách giá trị (trạng thái, nhãn lỗi) khai đúng một chỗ ở `domain/`; nơi khác suy ra từ đó.
- Hàm có nhiều loại kết quả thì trả `{ status: ... }`, không trộn mảng với chuỗi.

Chi tiết: `spec/15-code-architecture.md`.
