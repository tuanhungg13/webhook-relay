import type { Id } from '../../../core/id.js';

/** Lý do endpoint bị vô hiệu hóa: App tự tắt (`manual`) hoặc hệ thống tắt vì lỗi kéo dài. */
export type EndpointDisabledReason = 'manual' | 'auto_failing';

/**
 * Một endpoint còn tồn tại (chưa xóa mềm), đủ mọi trường kể cả secret.
 *
 * Kiểu này chỉ dùng bên trong hệ thống: đổi sang JSON trả cho App thì phải bỏ secret
 * (API-31, xem `endpoint.view.ts`).
 */
export interface Endpoint {
  id: Id<'endpoint'>;
  appId: Id<'app'>;
  customerId: string;
  url: string;
  eventTypes: string[];
  /** Secret đang dùng để ký webhook, dạng `whsec_<base64>`; không bao giờ đưa vào log (SEC-13). */
  secret: string;
  /** Secret trước lần xoay gần nhất, còn hiệu lực tới `previousSecretExpiresAt` (API-35). */
  previousSecret: string | null;
  previousSecretExpiresAt: Date | null;
  /** Số request mỗi giây tối đa gửi tới endpoint. */
  rateLimitRps: number;
  /** Số request đồng thời tối đa tới endpoint. */
  maxConcurrency: number;
  /** Lúc bắt đầu chuỗi lỗi liên tiếp hiện tại; null khi lần gửi gần nhất thành công (RTY-10). */
  firstFailureAt: Date | null;
  /** null = đang hoạt động. Luôn đi cùng `disabledReason` (ràng buộc ở database). */
  disabledAt: Date | null;
  disabledReason: EndpointDisabledReason | null;
  createdAt: Date;
  updatedAt: Date;
}
