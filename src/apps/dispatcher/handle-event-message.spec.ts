import { newId } from '../../core/id.js';
import type { FanOutResult } from '../../features/delivery/use-cases/fan-out-event.use-case.js';
import { handleEventMessage } from './handle-event-message.js';

/** Gọi hàm với use case giả trả `result`. */
function run(body: string, result: FanOutResult) {
  const execute = vi.fn(() => Promise.resolve(result));
  const logger = { debug: vi.fn(), warn: vi.fn() };
  return {
    execute,
    logger,
    done: handleEventMessage(body, { execute }, logger),
  };
}

describe('handleEventMessage', () => {
  it('fans out the event named by the message', async () => {
    const id = newId('event', Date.now());
    const { execute, logger, done } = run(id, {
      status: 'dispatched',
      endpointCount: 2,
    });
    await done;
    expect(execute).toHaveBeenCalledExactlyOnceWith(id);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts an event that no longer exists, so the message is acknowledged', async () => {
    const { logger, done } = run(newId('event', Date.now()), {
      status: 'event_gone',
    });
    await done;
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'nonsense', newId('delivery', Date.now())])(
    'rejects %j, which is not an event id',
    async (body) => {
      const { execute, done } = run(body, { status: 'event_gone' });
      await expect(done).rejects.toThrow('not an event id');
      expect(execute).not.toHaveBeenCalled();
    },
  );
});
