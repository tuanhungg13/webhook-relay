/** Mã lỗi mạng của Node khi không nối được tới máy chủ hoặc kết nối bị đứt. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** Lỗi này có phải lỗi mạng (máy chủ tắt, đứt kết nối, không phân giải được tên) không? */
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as Error & { code?: unknown };
  return typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
}
