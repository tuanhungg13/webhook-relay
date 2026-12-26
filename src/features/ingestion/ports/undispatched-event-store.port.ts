import type { Id } from '../../../core/id.js';

/** Port tìm sự kiện bị lạc: đã rời outbox nhưng mãi không được fan-out (R2b, spec 08). */
export interface UndispatchedEventStore {
  /**
   * Ghi dấu "vừa đẩy lại" cho các sự kiện bị lạc rồi trả ID của chúng, cũ nhất trước. Nhờ dấu này, một
   * sự kiện chỉ bị đẩy lại nhiều nhất một lần mỗi khoảng chờ (RCN-03).
   *
   * Sự kiện còn trong outbox không tính là bị lạc: relay vẫn đang giữ nó.
   */
  markRequeued(input: MarkRequeuedInput): Promise<Id<'event'>[]>;
}

/** Đầu vào của `markRequeued`. */
export interface MarkRequeuedInput {
  /** Giờ ghi vào dấu đẩy lại. */
  now: Date;
  /** Chỉ lấy sự kiện nhận trước mốc này, và lần đẩy lại gần nhất (nếu có) cũng trước mốc này. */
  staleBefore: Date;
  limit: number;
}
