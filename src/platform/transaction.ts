/** Nhãn chỉ tồn tại lúc biên dịch, để không object nào khác bị nhận nhầm là `Transaction`. */
declare const transactionBrand: unique symbol;

/**
 * Một transaction database đang mở, dạng "mờ" (opaque): bên nhận chỉ chuyển tiếp được, không
 * đọc hay chạy SQL trên nó được. Chỉ adapter mới đổi nó về kết nối thật.
 *
 * Nhờ vậy hai module ghi được trong CÙNG một transaction (cùng thành công hoặc cùng hủy) mà
 * module này không chạm vào bảng của module kia (ARCH-17).
 */
export interface Transaction {
  readonly [transactionBrand]: true;
}

/**
 * Việc cần chạy thêm bên trong transaction của bên khác. Ném lỗi thì cả transaction bị hủy.
 * Không được gọi HTTP hay chờ lâu ở đây: transaction đang giữ một kết nối và các khóa dòng.
 */
export type TransactionStep = (tx: Transaction) => Promise<void>;
