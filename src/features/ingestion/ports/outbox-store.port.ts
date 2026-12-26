import type { Id } from '../../../core/id.js';

/** Port của bảng `outbox`: các sự kiện đã nhận mà chưa chuyển sang hàng đợi (REL-07). */
export interface OutboxStore {
  /**
   * Lấy tối đa `limit` sự kiện cũ nhất chưa chuyển, gọi `publish` với ID của chúng, rồi xóa khỏi
   * outbox; tất cả trong một transaction. `publish` ném lỗi thì không xóa gì và ném tiếp lỗi đó
   * (REL-02). Hết việc thì không gọi `publish`. Trả số sự kiện đã chuyển.
   *
   * Nhiều bản chạy cùng lúc không bao giờ lấy trùng dòng của nhau (REL-04).
   */
  relayBatch(
    limit: number,
    publish: (ids: Id<'event'>[]) => Promise<void>,
  ): Promise<number>;
}
