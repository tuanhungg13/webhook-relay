import { ErrorReply } from 'redis';
import { MicroBatcher } from '../../platform/micro-batcher.js';
import type {
  MessageSource,
  QueueMessage,
} from '../../platform/queue-consumer.js';
import type { Redis } from './client.js';

/** Số tin tối đa xác nhận bằng một lượt lệnh. */
const MAX_ACK_BATCH = 500;

/** Tên trường duy nhất trong mỗi tin: ID của việc cần làm (ARC-10). */
const ID_FIELD = 'id';
/** Chưa có tin thì chờ trên Redis tối đa chừng này rồi quay ra, để tiến trình còn kiểm tra lệnh dừng. */
const BLOCK_MS = 1_000;
/** Quá `BLOCK_MS` thêm chừng này mà Redis chưa trả lời thì coi như nó treo. */
const BLOCK_GRACE_MS = 2_000;

/**
 * Đẩy một tin cho mỗi ID vào hàng đợi (Redis Stream), gộp thành một lượt gọi. Có tin nào lỗi thì ném
 * lỗi; khi đó một phần tin có thể đã vào, bên gọi đẩy lại cả lô là an toàn (tin trùng vô hại).
 *
 * `maxLength` cắt bớt tin cũ nhất khi hàng đợi dài quá ngưỡng (BP-03); dấu `~` cho Redis cắt xấp xỉ
 * theo khối, nhanh hơn cắt chính xác.
 */
export async function appendToStream(
  redis: Redis,
  target: { stream: string; maxLength: number },
  ids: readonly string[],
): Promise<void> {
  const batch = redis.multi();
  for (const id of ids) {
    batch.xAdd(
      target.stream,
      '*',
      { [ID_FIELD]: id },
      {
        TRIM: {
          strategy: 'MAXLEN',
          strategyModifier: '~',
          threshold: target.maxLength,
        },
      },
    );
  }
  await batch.execAsPipeline();
}

/** Một dòng của stream như client trả về. */
interface StreamEntry {
  id: string;
  message: Record<string, string>;
}

/** Thứ cần để đọc một stream. */
export interface RedisStreamSourceDeps {
  redis: Redis;
  /** Kết nối RIÊNG cho lệnh chờ tin: lệnh này chiếm cả kết nối, dùng chung thì mọi lệnh khác xếp hàng sau nó. */
  blockingRedis: Redis;
}

/** Đọc stream nào, với tư cách ai. */
export interface RedisStreamSourceOptions {
  stream: string;
  /** Nhóm đọc (consumer group): mỗi tin chỉ giao cho một thành viên của nhóm. */
  group: string;
  /** Tên thành viên này trong nhóm. */
  consumer: string;
  /** Tin đã giao mà quá chừng này chưa xác nhận thì coi như bị bỏ dở (`CLAIM_MIN_IDLE`). */
  minIdleMs: number;
}

/** Đọc tin từ một Redis Stream qua nhóm đọc. */
export class RedisStreamSource implements MessageSource {
  /** Tin thường xong cả loạt cùng lúc, nên xác nhận cả loạt bằng một lượt lệnh (D-32). */
  private readonly acks = new MicroBatcher<string, void>(
    async (messageIds) => {
      await this.ackAll(messageIds);
      return messageIds.map(() => undefined);
    },
    // Chia nhỏ vô ích: xác nhận lỗi là do Redis chứ không do tin nào cả, và tin sẽ được giao lại.
    { maxBatch: MAX_ACK_BATCH, maxConcurrent: 1, shouldSplit: () => false },
  );

  constructor(
    private readonly deps: RedisStreamSourceDeps,
    private readonly options: RedisStreamSourceOptions,
  ) {}

  /** `XREADGROUP ... BLOCK`: lấy tin chưa ai nhận (`>`), chưa có thì chờ tối đa 1 giây. */
  read(count: number): Promise<QueueMessage[]> {
    const { stream, group, consumer } = this.options;
    return this.withGroup(async () => {
      // Hạn chờ của client không áp dụng cho lệnh `BLOCK` đã gửi đi, nên phải tự hủy (đã đo).
      const reader = this.deps.blockingRedis.withCommandOptions({
        abortSignal: AbortSignal.timeout(BLOCK_MS + BLOCK_GRACE_MS),
        rejectInFlight: true,
      });
      const reply = await reader.xReadGroup(
        group,
        consumer,
        { key: stream, id: '>' },
        { COUNT: count, BLOCK: BLOCK_MS },
      );
      // Chỉ đọc một stream nên chỉ có phần tử đầu; thư viện khai kiểu của `messages` là `any`.
      const entries: StreamEntry[] = reply?.[0]?.messages ?? [];
      return entries.map((entry) => toMessage(entry, 1));
    });
  }

  /**
   * Nhận lại tin bỏ dở: `XPENDING` để biết tin nào và đã giao mấy lần, rồi `XCLAIM` để giành về.
   * Không dùng `XAUTOCLAIM` vì nó không cho biết số lần giao. Hai bản cùng giành một tin thì chỉ một
   * bản được, vì `XCLAIM` kiểm lại thời gian bỏ dở.
   */
  reclaim(count: number): Promise<QueueMessage[]> {
    const { stream, group, consumer, minIdleMs } = this.options;
    return this.withGroup(async () => {
      const abandoned = await this.deps.redis.xPendingRange(
        stream,
        group,
        '-',
        '+',
        count,
        { IDLE: minIdleMs },
      );
      if (abandoned.length === 0) return [];
      const deliveries = new Map(
        abandoned.map((entry) => [entry.id, entry.deliveriesCounter]),
      );
      const claimed = await this.deps.redis.xClaim(
        stream,
        group,
        consumer,
        minIdleMs,
        [...deliveries.keys()],
      );
      return claimed
        .filter((entry) => entry !== null)
        .map((entry) => toMessage(entry, (deliveries.get(entry.id) ?? 0) + 1));
    });
  }

  /** Xem `ackAll`. */
  ack(messageId: string): Promise<void> {
    return this.acks.call(messageId);
  }

  /**
   * Xác nhận xong rồi XÓA tin. Chỉ `XACK` thì tin vẫn nằm lại mãi (đã đo): độ dài hàng đợi không còn
   * nói lên số việc đang chờ, và Redis đầy thì không tự thoát ra được. Xóa được vì mỗi stream chỉ có
   * một nhóm đọc.
   */
  private async ackAll(messageIds: string[]): Promise<void> {
    const { stream, group } = this.options;
    await this.deps.redis
      .multi()
      .xAck(stream, group, messageIds)
      .xDel(stream, messageIds)
      .exec();
  }

  /**
   * Chạy `command`; nhóm đọc chưa có (lần chạy đầu, hoặc Redis vừa mất sạch dữ liệu) thì tạo rồi trả
   * rỗng, lượt sau đọc tiếp. Tạo từ vị trí `0` để không sót tin đã vào hàng trước khi có nhóm.
   */
  private async withGroup(
    command: () => Promise<QueueMessage[]>,
  ): Promise<QueueMessage[]> {
    try {
      return await command();
    } catch (error) {
      if (!isReply(error, 'NOGROUP')) throw error;
      await this.createGroup();
      return [];
    }
  }

  /** Tạo nhóm đọc (và stream nếu chưa có); bản khác vừa tạo xong thì thôi. */
  private async createGroup(): Promise<void> {
    const { stream, group } = this.options;
    try {
      await this.deps.redis.xGroupCreate(stream, group, '0', {
        MKSTREAM: true,
      });
    } catch (error) {
      if (!isReply(error, 'BUSYGROUP')) throw error;
    }
  }
}

/** Redis có trả lời lỗi bắt đầu bằng `code` không. */
function isReply(error: unknown, code: string): boolean {
  return error instanceof ErrorReply && error.message.startsWith(code);
}

/** Đổi một dòng của stream sang tin; thiếu trường `id` thì nội dung rỗng, bên xử lý sẽ từ chối. */
function toMessage(entry: StreamEntry, deliveryCount: number): QueueMessage {
  return {
    messageId: entry.id,
    body: entry.message[ID_FIELD] ?? '',
    deliveryCount,
  };
}
