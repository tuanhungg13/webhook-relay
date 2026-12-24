import { DELIVERY_STATUSES } from '../../../core/delivery-state.js';
import { newId } from '../../../core/id.js';
import type { DeliveryDetail } from '../ports/delivery-query-store.port.js';
import { toDeliveryDetailView } from './delivery.view.js';

/** Giờ gốc của các ca test. */
const AT = new Date('2026-10-08T10:00:00Z');

/** Một delivery chi tiết ở trạng thái `status`, có một attempt lỗi 500. */
function detail(status: DeliveryDetail['status']): DeliveryDetail {
  return {
    id: newId('delivery', AT.getTime()),
    eventId: newId('event', AT.getTime()),
    endpointId: newId('endpoint', AT.getTime()),
    status,
    failedReason: status === 'failed' ? 'exhausted' : null,
    attemptCount: 1,
    nextAttemptAt: AT,
    lastError: 'http 500',
    createdAt: AT,
    updatedAt: AT,
    attempts: [
      {
        id: newId('attempt', AT.getTime()),
        attemptNumber: 1,
        startedAt: AT,
        durationMs: 120,
        httpStatus: 500,
        responseSnippet: 'oops',
        error: null,
      },
    ],
  };
}

// U4
describe('toDeliveryDetailView', () => {
  it.each(DELIVERY_STATUSES)(
    'next_attempt_at only when pending (%s)',
    (status) => {
      const view = toDeliveryDetailView(detail(status));
      expect(view.next_attempt_at).toBe(
        status === 'pending' ? AT.toISOString() : null,
      );
    },
  );

  it('has exactly the public fields; nothing internal leaks', () => {
    const view = toDeliveryDetailView(detail('failed'));
    expect(Object.keys(view).sort()).toEqual(
      [
        'attempt_count',
        'attempts',
        'created_at',
        'endpoint_id',
        'event_id',
        'failed_reason',
        'id',
        'last_error',
        'next_attempt_at',
        'status',
        'updated_at',
      ].sort(),
    );
    expect(view.attempts[0]).toEqual({
      id: expect.stringMatching(/^att_/),
      attempt_number: 1,
      started_at: AT.toISOString(),
      duration_ms: 120,
      http_status: 500,
      response_snippet: 'oops',
      error: null,
    });
  });
});
