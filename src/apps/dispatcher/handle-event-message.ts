import { parseId } from '../../core/id.js';
import type { FanOutEvent } from '../../features/delivery/use-cases/fan-out-event.use-case.js';
import type { Logger } from '../../platform/logger.js';

/**
 * Xử lý một tin của hàng đợi sự kiện: đọc ID sự kiện rồi fan-out. Nội dung không phải ID sự kiện thì ném
 * lỗi, để tin đi đường tin độc (WRK-11).
 */
export async function handleEventMessage(
  body: string,
  fanOut: Pick<FanOutEvent, 'execute'>,
  logger: Pick<Logger, 'debug' | 'warn'>,
): Promise<void> {
  const eventId = parseId('event', body);
  if (eventId === null) throw new Error('message body is not an event id');
  const result = await fanOut.execute(eventId);
  switch (result.status) {
    case 'dispatched':
      logger.debug(
        { event_id: eventId, deliveries: result.endpointCount },
        'event dispatched',
      );
      return;
    case 'event_gone':
      logger.warn({ event_id: eventId }, 'event no longer exists, skipped');
      return;
  }
}
