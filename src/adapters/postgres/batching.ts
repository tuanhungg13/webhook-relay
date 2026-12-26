import type pg from 'pg';
import {
  MicroBatcher,
  type MicroBatcherOptions,
} from '../../platform/micro-batcher.js';
import type { Transaction } from '../../platform/transaction.js';
import { isDatabaseUnavailable } from './errors.js';
import { clientOf } from './transaction.js';

/**
 * Số dòng tối đa trong một câu SQL gộp. Không phải càng lớn càng nhanh: 500 việc tới cùng lúc mà vào hết một
 * lô thì các bước phải chạy nối đuôi nhau, còn chia thành 4 lô thì chúng chạy song song. Đo trên
 * `dispatcher`: lô 500 được 1.800 sự kiện/giây, lô 125 được 5.800, lô 50 được 3.300.
 */
const MAX_BATCH = 125;
/** Số lô của một adapter chạy cùng lúc; mỗi lô giữ một kết nối nên phải nhỏ hơn `DB_POOL_SIZE`. */
const MAX_CONCURRENT_BATCHES = 4;

/**
 * Bộ gom lô cho câu SQL (D-32): nhiều lời gọi cùng lúc đi chung một câu. `run` phải là MỘT câu lệnh hoặc MỘT
 * transaction, vì lô lỗi sẽ được chia nhỏ chạy lại. Database chết thì không chia: phần nào cũng sẽ lỗi.
 */
export function createPostgresBatcher<Item, Result>(
  run: (items: Item[]) => Promise<Result[]>,
  weight?: MicroBatcherOptions<Item>['weight'],
): MicroBatcher<Item, Result> {
  return new MicroBatcher(run, {
    maxBatch: MAX_BATCH,
    maxConcurrent: MAX_CONCURRENT_BATCHES,
    shouldSplit: (error) => !isDatabaseUnavailable(error),
    weight,
  });
}

/**
 * Gom các lời gọi diễn ra trong CÙNG một transaction do module khác mở (ARCH-17) thành một câu SQL.
 *
 * Bên mở transaction gom nhiều việc vào một lần commit rồi gọi `TransactionStep` của từng việc cùng lúc; mỗi
 * bước chỉ biết việc của mình nên phải gộp lại ở đây, không thì 100 việc là 100 lượt đi về.
 */
export class TransactionBatcher<Item> {
  private readonly batchers = new WeakMap<
    Transaction,
    MicroBatcher<Item, void>
  >();

  constructor(
    private readonly run: (
      client: pg.PoolClient,
      items: Item[],
    ) => Promise<void>,
  ) {}

  /** Ghi `item` trên transaction `tx`, chung câu lệnh với các lời gọi cùng lúc trên `tx`. */
  call(tx: Transaction, item: Item): Promise<void> {
    let batcher = this.batchers.get(tx);
    if (!batcher) {
      batcher = new MicroBatcher<Item, void>(
        async (items) => {
          await this.run(clientOf(tx), items);
          return items.map(() => undefined);
        },
        {
          maxBatch: MAX_BATCH,
          // Một kết nối chỉ chạy được một câu mỗi lúc.
          maxConcurrent: 1,
          // Một câu lỗi là cả transaction hỏng, chia nhỏ chạy lại cũng vô ích.
          shouldSplit: () => false,
        },
      );
      this.batchers.set(tx, batcher);
    }
    return batcher.call(item);
  }
}
