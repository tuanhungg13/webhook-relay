import { errorFields, type Logger } from './logger.js';
import { backoffDelayMs, OutageLog } from './outage.js';
import { sleepUnlessStopped } from './sleep.js';

/** Một tin lấy từ hàng đợi. */
export interface QueueMessage {
  /** Mã của tin trong hàng đợi, dùng để xác nhận xong; khác với nội dung tin. */
  messageId: string;
  /** Nội dung tin: ID của sự kiện hoặc delivery cần xử lý (ARC-10). */
  body: string;
  /** Tin này đã được giao mấy lần, tính cả lần này; tin mới là 1. */
  deliveryCount: number;
}

/**
 * Nơi lấy tin (bản thật: `RedisStreamSource`). Tin đã lấy mà chưa `ack` thì hàng đợi vẫn giữ; tiến
 * trình chết giữa chừng thì tiến trình khác lấy lại được bằng `reclaim`.
 */
export interface MessageSource {
  /** Lấy tối đa `count` tin mới; chưa có tin thì chờ một lúc ngắn rồi trả `[]`. */
  read(count: number): Promise<QueueMessage[]>;
  /** Nhận lại tối đa `count` tin mà ai đó đã lấy nhưng bỏ dở quá lâu (DIS-05). */
  reclaim(count: number): Promise<QueueMessage[]>;
  /** Xác nhận đã xử lý xong; tin không bao giờ được giao lại nữa. */
  ack(messageId: string): Promise<void>;
}

/** Thứ vòng đọc hàng đợi cần. */
export interface QueueConsumerDeps {
  source: MessageSource;
  /** Xử lý một tin. Phải an toàn khi chạy lặp: cùng một tin có thể được giao nhiều lần. */
  handle: (body: string) => Promise<void>;
  /** Lỗi này có phải do database hay Redis đang chết không (chờ rồi thử lại, không phải lỗi của tin). */
  isOutage: (error: unknown) => boolean;
  logger: Pick<Logger, 'error'>;
}

/** Cấu hình vòng đọc hàng đợi. */
export interface QueueConsumerOptions {
  /** Tên hàng đợi, để ghi log. */
  queue: string;
  /** Số tin xử lý song song tối đa (NODE-01). */
  concurrency: number;
  /** Bao lâu một lần đi nhận lại tin bỏ dở (`XAUTOCLAIM_INTERVAL`). */
  reclaimIntervalMs: number;
  /** Tin đã giao quá chừng này lần thì rút khỏi hàng đợi (`MAX_DELIVERY_COUNT`, WRK-11). */
  maxDeliveries: number;
}

/**
 * Vòng đọc hàng đợi dùng chung cho mọi tiến trình tiêu thụ tin: lấy tin vừa đủ số chỗ trống, chạy
 * song song, xong thì xác nhận.
 *
 * - Đủ `concurrency` việc thì không lấy thêm: tin chờ trong hàng đợi, không dồn trong bộ nhớ (WRK-07).
 * - Database hay Redis chết: GIỮ tin và thử lại sau khi chờ tăng dần (RES-02). Không coi là lỗi của
 *   tin, nếu không database nghỉ vài phút là mọi tin đều bị xem như tin độc.
 * - Lỗi khác: không xác nhận, tin được giao lại sau; quá `maxDeliveries` lần thì rút (WRK-11). Dữ liệu
 *   không mất vì bản đúng nằm trong Postgres và reconciler sẽ đẩy lại.
 */
export class QueueConsumer {
  private readonly stopping = new AbortController();
  private readonly running = new Set<Promise<void>>();
  /** Số tin đang giữ lại chờ hạ tầng sống lại. */
  private waitingOutOutage = 0;
  private lastReclaimAt = -Infinity;
  private loopDone: Promise<void> = Promise.resolve();
  private readonly queueOutage: OutageLog;
  private readonly handlerOutage: OutageLog;

  constructor(
    private readonly deps: QueueConsumerDeps,
    private readonly options: QueueConsumerOptions,
  ) {
    this.queueOutage = new OutageLog(deps.logger, 'queue is unavailable');
    this.handlerOutage = new OutageLog(
      deps.logger,
      'message kept until the outage ends',
    );
  }

  /** Bắt đầu vòng đọc (chạy nền, không chờ). */
  start(): void {
    this.loopDone = this.run();
  }

  /**
   * Dừng êm (WRK-04): thôi lấy tin, chờ các tin đang xử lý xong. Tin đang giữ vì hạ tầng chết thì buông
   * ra, chưa xác nhận, nên tiến trình khác nhận lại được. Thời hạn tổng do `shutdownGracefully` lo.
   */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loopDone;
    await Promise.all(this.running);
  }

  /**
   * Thân vòng đọc: hết chỗ trống thì chờ một tin xong, còn chỗ thì lấy thêm vừa đủ. Chạy tới khi được bảo
   * dừng; không bao giờ ném lỗi, vì không ai đứng chờ để bắt nó.
   */
  private async run(): Promise<void> {
    const { signal } = this.stopping;
    let failures = 0;
    while (!signal.aborted) {
      const free = this.options.concurrency - this.running.size;
      if (free === 0) {
        await Promise.race(this.running);
        continue;
      }
      try {
        for (const message of await this.fetch(free)) this.track(message);
        failures = 0;
      } catch (error) {
        this.queueOutage.failed(error, { queue: this.options.queue });
        await sleepUnlessStopped(backoffDelayMs(++failures), signal);
      }
    }
  }

  /** Lấy tin cho `free` chỗ trống: tới lượt thì ưu tiên tin bỏ dở, không có mới lấy tin mới. */
  private async fetch(free: number): Promise<QueueMessage[]> {
    const { source } = this.deps;
    // Đang chờ hạ tầng sống lại thì không giành tin của bản khác: họ cũng đang giữ và chờ như mình, giành
    // qua giành lại chỉ làm số lần giao tăng tới ngưỡng tin độc.
    const now = performance.now();
    if (
      this.waitingOutOutage === 0 &&
      now - this.lastReclaimAt >= this.options.reclaimIntervalMs
    ) {
      const abandoned = await source.reclaim(free);
      // Lấy được đầy lô nghĩa là có thể còn nữa: lượt sau đi nhận tiếp ngay.
      if (abandoned.length < free) this.lastReclaimAt = now;
      if (abandoned.length > 0) return abandoned;
    }
    return source.read(free);
  }

  /** Chạy một tin và giữ promise của nó trong `running` tới khi xong. */
  private track(message: QueueMessage): void {
    const job = this.process(message).finally(() => this.running.delete(job));
    this.running.add(job);
  }

  /** Xử lý trọn một tin; không bao giờ ném lỗi (WRK-11). */
  private async process(message: QueueMessage): Promise<void> {
    const { logger } = this.deps;
    const fields = {
      queue: this.options.queue,
      message: message.body,
      delivery_count: message.deliveryCount,
    };
    if (message.deliveryCount > this.options.maxDeliveries) {
      logger.error(fields, 'poison message removed from the queue');
      return this.ack(message);
    }
    try {
      await this.handleThroughOutages(message);
    } catch (error) {
      logger.error(
        { ...fields, error: errorFields(error) },
        'message failed, it will be delivered again',
      );
      return;
    }
    await this.ack(message);
  }

  /** Gọi `handle`; hạ tầng chết thì chờ rồi gọi lại cùng tin đó, tới khi được hoặc đang dừng. */
  private async handleThroughOutages(message: QueueMessage): Promise<void> {
    const { signal } = this.stopping;
    for (let failures = 1; ; failures++) {
      try {
        return await this.deps.handle(message.body);
      } catch (error) {
        if (!this.deps.isOutage(error) || signal.aborted) throw error;
        this.handlerOutage.failed(error, { queue: this.options.queue });
        this.waitingOutOutage++;
        await sleepUnlessStopped(backoffDelayMs(failures), signal);
        this.waitingOutOutage--;
        if (signal.aborted) throw error;
      }
    }
  }

  /** Xác nhận xong. Lỗi thì chỉ log: tin được giao lại và xử lý lặp là vô hại. */
  private async ack(message: QueueMessage): Promise<void> {
    try {
      await this.deps.source.ack(message.messageId);
    } catch (error) {
      this.queueOutage.failed(error, { queue: this.options.queue });
    }
  }
}
