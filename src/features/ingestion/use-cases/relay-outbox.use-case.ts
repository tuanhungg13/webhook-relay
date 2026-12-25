import type { EventQueue } from '../ports/event-queue.port.js';
import type { OutboxStore } from '../ports/outbox-store.port.js';

/** Use case: chuyển sự kiện vừa nhận từ outbox sang hàng đợi sự kiện (spec 06, Outbox relay). */
export class RelayOutbox {
  constructor(
    private readonly outbox: OutboxStore,
    private readonly queue: EventQueue,
    /** Số sự kiện tối đa mỗi lượt (`RELAY_BATCH_SIZE`). */
    private readonly batchSize: number,
  ) {}

  /** Chuyển một lô. `full`: lô đầy, có thể còn nữa nên chạy tiếp ngay (REL-01). */
  async execute(): Promise<{ relayed: number; full: boolean }> {
    const relayed = await this.outbox.relayBatch(this.batchSize, (ids) =>
      this.queue.publish(ids),
    );
    return { relayed, full: relayed === this.batchSize };
  }
}
