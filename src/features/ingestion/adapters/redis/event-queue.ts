import type { Id } from '../../../../core/id.js';
import type { Redis } from '../../../../adapters/redis/client.js';
import { appendToStream } from '../../../../adapters/redis/stream.js';
import type { EventQueue } from '../../ports/event-queue.port.js';

/** Tên stream của hàng đợi sự kiện trong Redis; module ingestion sở hữu. */
export const EVENT_STREAM = 'whr:events';

/** Hiện thực port `EventQueue` bằng Redis Stream. `maxLength` là `STREAM_MAXLEN` (BP-03). */
export class RedisEventQueue implements EventQueue {
  constructor(
    private readonly redis: Redis,
    private readonly maxLength: number,
  ) {}

  /** Một tin cho mỗi sự kiện, gộp một lượt gọi. */
  publish(ids: readonly Id<'event'>[]): Promise<void> {
    return appendToStream(
      this.redis,
      { stream: EVENT_STREAM, maxLength: this.maxLength },
      ids,
    );
  }
}
