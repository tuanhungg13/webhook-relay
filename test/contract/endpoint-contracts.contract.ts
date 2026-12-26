import { type Id, newId } from '../../src/core/id.js';
import type {
  EndpointHealth,
  EndpointOwnership,
  EndpointSubscriptions,
  EndpointTargetReader,
} from '../../src/features/endpoints/contract/endpoints.contract.js';
import type { Endpoint } from '../../src/features/endpoints/domain/endpoint.js';
import type { TransactionStep } from '../../src/platform/transaction.js';
import {
  buildEndpoint,
  type EndpointStoreHarness,
} from './endpoint-store.contract.js';

/** Bản hiện thực contract của module endpoints cần kiểm, kèm store để dựng dữ liệu. */
export interface EndpointContractsHarness extends EndpointStoreHarness {
  contracts: EndpointSubscriptions &
    EndpointTargetReader &
    EndpointHealth &
    EndpointOwnership;
  /** Chạy `step` trong một transaction rồi commit; ném lỗi thì hủy. */
  inTransaction: (step: TransactionStep) => Promise<void>;
}

/**
 * Bộ contract test của những gì module endpoints mở cho module khác (ARCH-12, ARCH-21): bản
 * Postgres và bản giả in-memory chạy đúng các ca này.
 *
 * `setup` được gọi trước mỗi ca và phải trả về dữ liệu RỖNG.
 */
export function describeEndpointContracts(
  name: string,
  setup: () => Promise<EndpointContractsHarness>,
): void {
  describe(`endpoints module contracts: ${name}`, () => {
    /** Giờ báo kết quả gửi đầu tiên trong ca `recordOutcome`. */
    const at = new Date('2026-10-08T10:00:00Z');
    let h: EndpointContractsHarness;
    let appId: Id<'app'>;
    let otherAppId: Id<'app'>;

    beforeEach(async () => {
      h = await setup();
      appId = await h.createApp();
      otherAppId = await h.createApp();
    });

    /** Thêm một endpoint của `owner`; mặc định đăng ký `order.created` cho `cus_1`. */
    async function add(
      overrides: Partial<Endpoint> = {},
      owner = appId,
    ): Promise<Id<'endpoint'>> {
      const endpoint = buildEndpoint(owner, overrides);
      await h.store.insertWithinLimit(endpoint, 100);
      return endpoint.id;
    }

    it('MC1: findSubscribed returns exactly the active endpoints of the customer that want the type', async () => {
      const match1 = await add({ eventTypes: ['order.created', 'order.paid'] });
      const match2 = await add();
      await add({ eventTypes: ['order.paid'] });
      await add({ customerId: 'cus_2' });
      await add({}, otherAppId);
      await h.store.softDelete(appId, await add(), at);
      await h.store.disable(appId, await add(), at);

      const query = { appId, customerId: 'cus_1', type: 'order.created' };
      const found = await h.contracts.findSubscribed(query);
      expect(found.sort()).toEqual([match1, match2].sort());
      expect(
        await h.contracts.findSubscribed({ ...query, customerId: 'cus_none' }),
      ).toEqual([]);
    });

    it('MC2: findTarget returns the current url and secrets of an active endpoint (WRK-06)', async () => {
      const id = await add({
        previousSecret: 'whsec_old',
        previousSecretExpiresAt: at,
      });
      const target = {
        status: 'active',
        url: 'https://shop.example/hook',
        secret: 'whsec_current',
        previousSecret: 'whsec_old',
        previousSecretExpiresAt: at,
      };
      expect(await h.contracts.findTarget(id)).toEqual(target);

      await h.store.update(appId, id, { url: 'https://new.example/h' }, at);
      expect(await h.contracts.findTarget(id)).toEqual({
        ...target,
        url: 'https://new.example/h',
      });
      expect(
        await h.contracts.findTarget(newId('endpoint', at.getTime())),
      ).toBeNull();
    });

    // `toEqual` với object chỉ có `status`: secret của endpoint đã dừng không được lọt ra ngoài.
    it('MC2b: findTarget says disabled or deleted without any secret; deleted wins over disabled', async () => {
      const id = await add();
      await h.store.disable(appId, id, at);
      expect(await h.contracts.findTarget(id)).toEqual({ status: 'disabled' });
      await h.store.enable(appId, id, at);
      expect(await h.contracts.findTarget(id)).toMatchObject({
        status: 'active',
      });
      await h.store.disable(appId, id, at);
      await h.store.softDelete(appId, id, at);
      expect(await h.contracts.findTarget(id)).toEqual({ status: 'deleted' });
    });

    it('MC3: recordOutcome keeps the first failure time and clears it on success (RTY-10)', async () => {
      const id = await add();
      const untouched = await add();
      const report = (succeeded: boolean, second: number) =>
        h.inTransaction((tx) =>
          h.contracts.recordOutcome(
            id,
            { succeeded, at: new Date(at.getTime() + second * 1_000) },
            tx,
          ),
        );
      const firstFailureAt = async (endpointId: Id<'endpoint'>) =>
        (await h.store.findById(appId, endpointId))?.firstFailureAt;

      await report(true, 0);
      expect(await firstFailureAt(id)).toBeNull();
      await report(false, 1);
      await report(false, 2);
      expect(await firstFailureAt(id)).toEqual(new Date(at.getTime() + 1_000));
      await report(true, 3);
      expect(await firstFailureAt(id)).toBeNull();
      expect(await firstFailureAt(untouched)).toBeNull();
    });

    it('MC3b: outcomes reported together in one transaction count in order, as if reported one by one', async () => {
      const [wasFailing, recovered, relapsed, failing] = await Promise.all([
        add(),
        add(),
        add(),
        add(),
      ]);
      const time = (second: number) => new Date(at.getTime() + second * 1_000);
      /** Báo `[endpoint, thành công?, giây thứ mấy]` cùng lúc trong một transaction. */
      const reportAll = (outcomes: [Id<'endpoint'>, boolean, number][]) =>
        h.inTransaction(async (tx) => {
          await Promise.all(
            outcomes.map(([id, succeeded, second]) =>
              h.contracts.recordOutcome(
                id,
                { succeeded, at: time(second) },
                tx,
              ),
            ),
          );
        });

      await reportAll([
        [wasFailing, false, 1],
        [recovered, false, 1],
        [relapsed, false, 1],
      ]);
      await reportAll([
        [wasFailing, false, 2],
        [recovered, false, 3],
        [recovered, true, 4],
        [relapsed, true, 5],
        [relapsed, false, 6],
        [relapsed, false, 7],
        [failing, false, 8],
        [failing, false, 9],
      ]);

      const failedAt = await Promise.all(
        [wasFailing, recovered, relapsed, failing].map(
          async (id) => (await h.store.findById(appId, id))?.firstFailureAt,
        ),
      );
      expect(failedAt).toEqual([time(1), null, time(6), time(8)]);
    });

    it('MC4: endpointBelongsToApp is true only for the owning app, soft-deleted endpoints included (API-04)', async () => {
      const id = await add();
      expect(await h.contracts.endpointBelongsToApp(appId, id)).toBe(true);
      expect(await h.contracts.endpointBelongsToApp(otherAppId, id)).toBe(
        false,
      );
      expect(
        await h.contracts.endpointBelongsToApp(
          appId,
          newId('endpoint', at.getTime()),
        ),
      ).toBe(false);

      await h.store.softDelete(appId, id, at);
      expect(await h.contracts.endpointBelongsToApp(appId, id)).toBe(true);
    });
  });
}
