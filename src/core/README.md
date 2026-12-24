# core — hàm thuần, không chứa nghiệp vụ

Hàm nhận dữ liệu vào, trả kết quả ra: sinh và đọc ID, kiểm IP và URL gửi ra ngoài, kiểm định dạng chuỗi, sinh secret đúng chuẩn.

- **Không chứa nghiệp vụ.** Cách phân biệt: nghiệp vụ đổi mà hàm phải đổi theo (lịch retry, trạng thái delivery) thì nó thuộc `features/<module>/domain/`. Hàm chỉ đổi khi một chuẩn hay định dạng đổi thì thuộc `core` (D-26).
- **Không đưa luật nghiệp vụ lên đây vì "hai module cùng cần".** Module sở hữu giữ luật, module kia hỏi qua contract.
- Chỉ đặt ở đây khi từ hai module trở lên dùng.
- Không I/O, không framework, không package npm (ARCH-10). Được dùng module thuần của Node như `node:crypto`.
- Không import khu vực nào khác.
- Viết test trước (TDD); test chạy không cần Docker (ARCH-22).

Chi tiết: `spec/15-code-architecture.md`.
