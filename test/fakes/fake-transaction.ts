import type { Transaction } from '../../src/platform/transaction.js';

/** Transaction giả cho các bản in-memory: chúng nhận rồi bỏ qua, vì không có database để hủy. */
export const FAKE_TX = {} as Transaction;
