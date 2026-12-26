/** Cấu hình của bộ gom lô. */
export interface MicroBatcherOptions<Item> {
  /** Số lời gọi tối đa trong một lô. */
  maxBatch: number;
  /** Số lô chạy cùng lúc tối đa. Đủ chừng này thì lời gọi mới phải đợi, và nhờ đợi mà gom được. */
  maxConcurrent: number;
  /**
   * Lô lỗi vì `error` thì có đáng chia nhỏ ra chạy lại không. Trả `false` khi lỗi không phải do nội dung
   * (vd database chết): chia nhỏ chỉ làm bên gọi phải chờ lâu hơn.
   */
  shouldSplit: (error: unknown) => boolean;
  /** Giới hạn thêm theo độ nặng (vd số byte), để nhiều tin lớn không dồn vào một lô khổng lồ. */
  weight?: { of: (item: Item) => number; max: number };
}

/** Một lời gọi đang đợi: dữ liệu của nó và cách trả kết quả về đúng bên gọi. */
interface Pending<Item, Result> {
  item: Item;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
}

/**
 * Gộp nhiều lời gọi rời nhau thành từng lô, để chúng đi chung một câu SQL và một lần chờ ghi đĩa (D-32).
 *
 * Không có đồng hồ chờ cho đủ lô: còn chỗ chạy thì chạy ngay với những gì đang có, kể cả một tin. Hết chỗ
 * thì lời gọi mới đợi, và lô kế tiếp chở hết những gì đã đợi. Vì vậy lúc vắng không chậm thêm, còn càng
 * đông thì lô càng lớn.
 *
 * Bên gọi không biết mình bị gộp: ai gọi thì nhận đúng kết quả hoặc lỗi của mình. Muốn vậy, `run` phải
 * "được cả hoặc không gì cả": lô lỗi thì coi như chưa làm gì, nên chia đôi chạy lại là an toàn.
 */
export class MicroBatcher<Item, Result> {
  private readonly waiting: Pending<Item, Result>[] = [];
  private running = 0;
  private scheduled = false;

  constructor(
    /** Chạy một lô; kết quả phải đủ và đúng thứ tự của `items`. */
    private readonly run: (items: Item[]) => Promise<Result[]>,
    private readonly options: MicroBatcherOptions<Item>,
  ) {}

  /** Đưa `item` vào hàng, trả về kết quả của riêng nó. */
  call(item: Item): Promise<Result> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ item, resolve, reject });
      this.schedule();
    });
  }

  /**
   * Hẹn chạy ngay sau đoạn code đồng bộ hiện tại, để các lời gọi liền nhau (vd trong một `Promise.all`) vào
   * chung một lô ngay từ đầu.
   */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  /** Khởi động lô tới khi hết chỗ chạy hoặc hết việc đợi. */
  private flush(): void {
    while (
      this.waiting.length > 0 &&
      this.running < this.options.maxConcurrent
    ) {
      this.running++;
      void this.settle(this.takeBatch()).finally(() => {
        this.running--;
        this.flush();
      });
    }
  }

  /** Lấy một lô từ đầu hàng, dừng khi đủ số lượng hoặc đủ nặng; luôn lấy ít nhất một. */
  private takeBatch(): Pending<Item, Result>[] {
    const { maxBatch, weight } = this.options;
    let size = Math.min(maxBatch, this.waiting.length);
    if (weight) {
      let total = weight.of(this.waiting[0]!.item);
      let fits = 1;
      while (fits < size) {
        total += weight.of(this.waiting[fits]!.item);
        if (total > weight.max) break;
        fits++;
      }
      size = fits;
    }
    return this.waiting.splice(0, size);
  }

  /**
   * Chạy một lô và trả kết quả cho từng bên gọi; không bao giờ ném lỗi. Lô lỗi thì chia đôi chạy lại, tới khi
   * chỉ còn đúng tin hỏng bị báo lỗi: một tin hỏng trong 500 tốn thêm khoảng 18 lượt, không phải 500.
   */
  private async settle(batch: Pending<Item, Result>[]): Promise<void> {
    /** Báo cùng một lỗi cho cả lô. */
    const rejectAll = (error: unknown) =>
      batch.forEach(({ reject }) => reject(error));
    try {
      const results = await this.run(batch.map(({ item }) => item));
      if (results.length !== batch.length) {
        // Lô đã chạy xong nên KHÔNG được chạy lại; đây là lỗi của `run`, phải lộ ra.
        rejectAll(
          new Error(`batch of ${batch.length} got ${results.length} results`),
        );
        return;
      }
      batch.forEach(({ resolve }, index) => resolve(results[index]!));
    } catch (error) {
      if (batch.length === 1 || !this.options.shouldSplit(error)) {
        rejectAll(error);
        return;
      }
      const middle = Math.ceil(batch.length / 2);
      await this.settle(batch.slice(0, middle));
      await this.settle(batch.slice(middle));
    }
  }
}
