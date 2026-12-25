import type { Id } from '../../../core/id.js';

/** Sự kiện không kèm payload: dùng cho danh sách (spec 05, nhẹ hơn). */
export interface EventSummary {
  id: Id<'event'>;
  customerId: string;
  type: string;
  createdAt: Date;
}

/** Sự kiện đầy đủ kèm payload. */
export interface EventRecord extends EventSummary {
  /** JSON App đã gửi, giữ nguyên nội dung (D-09). */
  payload: unknown;
}
