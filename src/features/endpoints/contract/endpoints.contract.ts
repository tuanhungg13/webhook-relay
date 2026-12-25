import type { Id } from '../../../core/id.js';
import type { Transaction } from '../../../platform/transaction.js';

/**
 * Contract của module endpoints: những gì module khác được hỏi hoặc báo cho nó (ARCH-12).
 *
 * Bảng `endpoints` chỉ module này được đọc/ghi (ARCH-16); module khác cần gì về endpoint thì gọi
 * các interface dưới đây. Mỗi interface phục vụ đúng một nhu cầu (ARCH-14). Bản thật:
 * `PostgresEndpointContracts`.
 */

/** Điều kiện để một endpoint nhận sự kiện: đúng app, đúng customer, có đăng ký loại sự kiện. */
export interface SubscriptionQuery {
  appId: Id<'app'>;
  customerId: string;
  type: string;
}

/** Tìm endpoint sẽ nhận một sự kiện, dùng khi fan-out (DIS-04). */
export interface EndpointSubscriptions {
  /**
   * ID các endpoint khớp `query`, chưa xóa mềm và không bị vô hiệu hóa; không có thì `[]`.
   * Đọc trong transaction `tx` của bên gọi.
   */
  findSubscribed(
    query: SubscriptionQuery,
    tx: Transaction,
  ): Promise<Id<'endpoint'>[]>;
}

/**
 * Endpoint còn hoạt động, kèm những gì cần để gửi webhook. Có secret dạng rõ (cần để ký, SEC-21):
 * chỉ worker được dùng, không bao giờ đưa vào log hay phản hồi API (SEC-13).
 */
export interface ActiveEndpointTarget {
  status: 'active';
  url: string;
  /** Secret đang dùng để ký. */
  secret: string;
  /** Secret trước lần xoay gần nhất; còn hạn thì worker ký thêm bằng nó (SEC-22). */
  previousSecret: string | null;
  previousSecretExpiresAt: Date | null;
}

/**
 * Đích gửi của một endpoint. Khi nào endpoint còn hoạt động là do module này quyết định; bên gọi
 * chỉ nhận kết luận, và chỉ nhận secret khi thật sự được gửi. Vừa xóa vừa bị vô hiệu hóa thì là
 * `deleted`.
 */
export type EndpointTarget =
  ActiveEndpointTarget | { status: 'deleted' } | { status: 'disabled' };

/** Đọc đích gửi của một endpoint. */
export interface EndpointTargetReader {
  /**
   * Đích gửi ở trạng thái HIỆN TẠI (WRK-06), không phải lúc tạo delivery; `null` nếu endpoint chưa
   * từng tồn tại.
   */
  findTarget(id: Id<'endpoint'>): Promise<EndpointTarget | null>;
}

/** Nhận báo cáo kết quả gửi để theo dõi endpoint có đang lỗi kéo dài không (RTY-10). */
export interface EndpointHealth {
  /**
   * Ghi nhận một lần gửi xong lúc `at`: thất bại thì đánh dấu mốc bắt đầu lỗi (giữ mốc cũ nếu đã
   * có), thành công thì xóa mốc đó. Ghi trong transaction `tx` của bên gọi.
   */
  recordOutcome(
    id: Id<'endpoint'>,
    outcome: { succeeded: boolean; at: Date },
    tx: Transaction,
  ): Promise<void>;
}

/** Kiểm quyền sở hữu, để module khác không lộ dữ liệu của app này cho app kia (API-04). */
export interface EndpointOwnership {
  /**
   * Endpoint `id` có thuộc app `appId` không. Endpoint đã xóa mềm vẫn tính là thuộc app, vì lịch
   * sử gửi của nó vẫn phải tra được (spec 04). Không tồn tại → `false`.
   */
  endpointBelongsToApp(appId: Id<'app'>, id: Id<'endpoint'>): Promise<boolean>;
}
