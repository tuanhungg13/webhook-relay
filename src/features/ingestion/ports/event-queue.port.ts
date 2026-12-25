import type { Id } from '../../../core/id.js';

/** Port đẩy việc vào hàng đợi sự kiện, nơi `dispatcher` lấy ra để fan-out. */
export interface EventQueue {
  /**
   * Đẩy ID các sự kiện vào hàng đợi. Ném lỗi thì có thể một phần đã vào: đẩy lại cả lô là an toàn vì
   * fan-out chạy lặp không tạo thêm delivery (DIS-02).
   */
  publish(ids: readonly Id<'event'>[]): Promise<void>;
}
