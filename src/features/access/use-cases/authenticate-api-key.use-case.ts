import { hashApiKey } from '../domain/api-key.js';
import type { Id } from '../../../core/id.js';
import type { AccessStore } from '../ports/access-store.port.js';

/** App sở hữu key vừa xác thực, kèm prefix của key để ghi log (SEC-13). */
export interface ApiKeyOwner {
  appId: Id<'app'>;
  keyPrefix: string;
}

/**
 * Use case: xác thực một API key mà App gửi lên (API-02).
 *
 * Chưa có cache: mỗi lần gọi là một truy vấn Postgres (cache là việc của giai đoạn 3).
 */
export class AuthenticateApiKey {
  constructor(private readonly store: AccessStore) {}

  /**
   * Trả về app sở hữu key nếu key còn hiệu lực, ngược lại trả null.
   * Key không tồn tại và key đã thu hồi cho cùng kết quả null để không lộ khác biệt (API-03).
   * Lỗi database được ném tiếp, bên gọi quyết định trả 503.
   */
  async execute(input: { apiKey: string }): Promise<ApiKeyOwner | null> {
    // Server chỉ lưu hash của key, nên băm key nhận được rồi tra theo hash.
    const found = await this.store.findActiveKeyByHash(
      hashApiKey(input.apiKey),
    );
    if (!found) return null;
    return { appId: found.appId, keyPrefix: found.prefix };
  }
}
