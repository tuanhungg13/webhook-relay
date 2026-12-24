/**
 * Phần tối đa của một lô dành cho delivery hết lease (D-23): phần còn lại dành cho delivery
 * đến hạn, để tin độc (delivery cứ xử lý là lỗi) quay vòng không bỏ đói delivery mới.
 */
const EXPIRED_LEASE_BATCH_SHARE = 0.5;

/** Số delivery hết lease tối đa trong một lô `limit`, làm tròn lên để lô 1 vẫn thu hồi được. */
export function maxExpiredInBatch(limit: number): number {
  return Math.ceil(limit * EXPIRED_LEASE_BATCH_SHARE);
}
