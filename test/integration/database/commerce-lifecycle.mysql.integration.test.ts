import { type MikroORM as CoreMikroORM, type EntityManager, IsolationLevel } from '@mikro-orm/core';
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy';
import { MikroORM, MySqlDriver } from '@mikro-orm/mysql';
import { ConflictException } from '@nestjs/common';

import {
    readMySqlIntegrationConnection,
    seedCatalogMaintenance,
} from 'test/integration/database/mysql-integration.config.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductCommandService } from '~/api/catalog/application/product-command.service.js';
import { ItemEntity } from '~/api/catalog/domain/entity/item.entity.js';
import { FulfillmentService } from '~/api/fulfillment/application/fulfillment.service.js';
import { FulfillmentStatus } from '~/api/fulfillment/domain/entity/fulfillment-status.js';
import { FulfillmentEntity } from '~/api/fulfillment/domain/entity/fulfillment.entity.js';
import { InventoryService } from '~/api/inventory/application/inventory.service.js';
import { InventoryMovementType } from '~/api/inventory/domain/entity/inventory-movement-type.js';
import { InventoryMovementEntity } from '~/api/inventory/domain/entity/inventory-movement.entity.js';
import { InventoryReservationStatus } from '~/api/inventory/domain/entity/inventory-reservation-status.js';
import { InventoryReservationEntity } from '~/api/inventory/domain/entity/inventory-reservation.entity.js';
import { MemberEntity } from '~/api/member/domain/entity/member.entity.js';
import { OrderExpirationService } from '~/api/order/application/order-expiration.service.js';
import { OrderService } from '~/api/order/application/order.service.js';
import { OrderItemEntity } from '~/api/order/domain/entity/order-item.entity.js';
import { OrderStatusHistoryEntity } from '~/api/order/domain/entity/order-status-history.entity.js';
import { OrderStatus } from '~/api/order/domain/entity/order-status.js';
import { OrderEntity } from '~/api/order/domain/entity/order.entity.js';
import type { DistributedLockService } from '~/api/order/infrastructure/distributed-lock.service.js';
import { PaymentWebhookService } from '~/api/payment/application/payment-webhook.service.js';
import { PaymentService } from '~/api/payment/application/payment.service.js';
import { PaymentAttemptStatus } from '~/api/payment/domain/entity/payment-attempt-status.js';
import { PaymentAttemptEntity } from '~/api/payment/domain/entity/payment-attempt.entity.js';
import { PaymentTransactionType } from '~/api/payment/domain/entity/payment-transaction-type.js';
import { PaymentTransactionEntity } from '~/api/payment/domain/entity/payment-transaction.entity.js';
import { PaymentWebhookEventStatus } from '~/api/payment/domain/entity/payment-webhook-event-status.js';
import { PaymentWebhookEventEntity } from '~/api/payment/domain/entity/payment-webhook-event.entity.js';
import { PaymentWebhookOutcome } from '~/api/payment/domain/entity/payment-webhook-outcome.js';
import { compareMoney } from '~/api/payment/domain/payment-money.js';
import { catalogSearchWriteEffects } from '~/api/search/application/catalog-search-write-effects.js';
import type { JwtPayload } from '~/global/jwt/payload/jwt.payload.js';
import { databaseEntities } from '~/infra/database/entities.js';
import { DatabaseSeeder } from '~/infra/database/seeders/DatabaseSeeder.js';

const describeCommerceMySql = process.env.MYSQL_INTEGRATION === '1' ? describe : describe.skip;

describeCommerceMySql('커머스 생명주기 MySQL 통합', () => {
    let orm: CoreMikroORM<MySqlDriver> | undefined;
    let customer: JwtPayload;
    let admin: JwtPayload;
    let seller: JwtPayload;
    let itemId: bigint;
    let initialStock: number;

    beforeAll(async () => {
        const connection = readMySqlIntegrationConnection();
        orm = await MikroORM.init<MySqlDriver>({
            driver: MySqlDriver,
            entities: [...databaseEntities],
            metadataProvider: ReflectMetadataProvider,
            ...connection,
            ensureDatabase: false,
            forceUtcTimezone: true,
            debug: false,
            pool: { min: 0, max: 8 },
        });
        const schemaDiff = await orm.schema.getUpdateSchemaSQL({ safe: true, dropTables: false });
        if (schemaDiff.trim().length > 0) {
            throw new Error(`Integration database does not match the applied migrations:\n${schemaDiff}`);
        }
    }, 60_000);

    beforeEach(async () => {
        await orm!.schema.clear();
        await seedCatalogMaintenance(orm!.em.fork());
        await seedDatabase(orm!.em.fork());

        const fixture = await orm!.em
            .fork()
            .findOneOrFail(
                ItemEntity,
                { sku: 'DEMO-KEYBOARD-BLACK-RED', product: { deletedAt: null }, deletedAt: null },
                { populate: ['product'] }
            );
        const customerEntity = await orm!.em.fork().findOneOrFail(MemberEntity, {
            email: 'customer@demo-nest.local',
        });
        const sellerEntity = await orm!.em.fork().findOneOrFail(MemberEntity, { email: 'seller@demo-nest.local' });
        const adminEntity = await orm!.em.fork().findOneOrFail(MemberEntity, { email: 'admin@demo-nest.local' });
        itemId = fixture.id;
        initialStock = fixture.stock;
        customer = { memberId: customerEntity.id, role: customerEntity.role };
        seller = { memberId: sellerEntity.id, role: sellerEntity.role };
        admin = { memberId: adminEntity.id, role: adminEntity.role };
    }, 60_000);

    afterAll(async () => {
        await orm?.close(true);
    });

    it('seed live Item을 예약하고 매입한 뒤 두 배송 완료까지 원장과 상태 이력을 보존한다', async () => {
        const services = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await services.order.order(customer, {
            idempotencyKey: 'mysql-completed-order',
            items: [{ itemId, quantity: 2 }],
        });
        const replay = await services.order.order(customer, {
            idempotencyKey: 'mysql-completed-order',
            items: [{ itemId, quantity: 2 }],
        });

        expect(replay.id).toBe(placed.id);
        await expect(
            services.order.order(customer, {
                idempotencyKey: 'mysql-completed-order',
                items: [{ itemId, quantity: 1 }],
            })
        ).rejects.toBeInstanceOf(ConflictException);

        const placedState = await readOrderState(orm!.em.fork(), placed.id);
        expect(placedState.order.status).toBe(OrderStatus.PENDING);
        expect(placedState.item.stock).toBe(initialStock - 2);
        expect(placedState.reservations).toHaveLength(1);
        expect(placedState.reservations[0]).toMatchObject({
            quantity: 2,
            status: InventoryReservationStatus.RESERVED,
        });
        expect(placedState.movements).toEqual([
            expect.objectContaining({
                type: InventoryMovementType.RESERVATION,
                quantityDelta: -2,
                stockAfter: initialStock - 2,
                referenceId: placed.orderNumber,
            }),
        ]);

        const attempt = await services.payment.createAttempt(customer, {
            orderId: placed.id,
            provider: 'mysql-provider',
            method: 'CARD',
            idempotencyKey: 'mysql-attempt-completed',
            providerPaymentId: 'mysql-payment-completed',
        });
        const capture = await services.payment.capture(admin, {
            paymentAttemptId: attempt.attempt.id,
            idempotencyKey: 'mysql-capture-completed',
            providerTransactionId: 'mysql-provider-capture-completed',
        });
        const providerReplay = await services.payment.capture(admin, {
            paymentAttemptId: attempt.attempt.id,
            idempotencyKey: 'mysql-capture-provider-replay',
            providerTransactionId: 'mysql-provider-capture-completed',
        });
        expect(providerReplay.transaction?.id).toBe(capture.transaction?.id);
        await expect(
            services.payment.refund(admin, {
                paymentAttemptId: attempt.attempt.id,
                amount: placed.totalPrice,
                idempotencyKey: 'mysql-refund-conflicting-provider-transaction',
                providerTransactionId: 'mysql-provider-capture-completed',
            })
        ).rejects.toBeInstanceOf(ConflictException);

        const orderItemId = placed.items[0].id;
        const first = await services.fulfillment.create(admin, {
            orderId: placed.id,
            idempotencyKey: 'mysql-first-fulfillment',
            items: [{ orderItemId, quantity: 1 }],
        });
        const second = await services.fulfillment.create(admin, {
            orderId: placed.id,
            idempotencyKey: 'mysql-second-fulfillment',
            items: [{ orderItemId, quantity: 1 }],
        });
        await deliver({
            fulfillmentService: services.fulfillment,
            actor: admin,
            fulfillmentId: first.id,
            trackingNumber: 'mysql-tracking-1',
        });
        await deliver({
            fulfillmentService: services.fulfillment,
            actor: admin,
            fulfillmentId: second.id,
            trackingNumber: 'mysql-tracking-2',
        });

        const completedState = await readOrderState(orm!.em.fork(), placed.id);
        expect(completedState.order.status).toBe(OrderStatus.COMPLETED);
        expect(completedState.order.completedAt).not.toBeNull();
        expect(completedState.item.stock).toBe(initialStock - 2);
        expect(completedState.reservations[0].status).toBe(InventoryReservationStatus.CONSUMED);
        expect(completedState.fulfillments).toHaveLength(2);
        expect(completedState.fulfillments.every(({ status }) => status === FulfillmentStatus.DELIVERED)).toBe(true);
        expect(completedState.attempts).toEqual([
            expect.objectContaining({ status: PaymentAttemptStatus.CAPTURED, requestedAmount: placed.totalPrice }),
        ]);
        expect(completedState.transactions).toEqual([
            expect.objectContaining({
                type: PaymentTransactionType.CAPTURE,
                amount: placed.totalPrice,
            }),
        ]);
        expect(completedState.histories.map(({ toStatus }) => toStatus)).toEqual([
            OrderStatus.PENDING,
            OrderStatus.CONFIRMED,
            OrderStatus.COMPLETED,
        ]);
    }, 30_000);

    it('동시 주문 생성을 한 주문으로 수렴시키고 취소 시 예약 재고를 정확히 한 번 복구한다', async () => {
        const locks = concurrentPassThroughLock(2);
        const firstServices = createServices(orm!.em.fork({ useContext: true }), locks);
        const secondServices = createServices(orm!.em.fork({ useContext: true }), locks);
        const command = {
            idempotencyKey: 'mysql-concurrent-cancelled-order',
            items: [{ itemId, quantity: 3 }],
        };

        const [first, second] = await Promise.all([
            firstServices.order.order(customer, command),
            secondServices.order.order(customer, command),
        ]);
        expect(second.id).toBe(first.id);

        const beforeCancel = await readOrderState(orm!.em.fork(), first.id);
        expect(beforeCancel.item.stock).toBe(initialStock - 3);
        expect(beforeCancel.reservations).toHaveLength(1);
        expect(beforeCancel.movements).toHaveLength(1);

        const cancelled = await firstServices.order.cancel(customer, {
            orderId: first.id,
            idempotencyKey: 'mysql-cancel-order',
            reason: 'MYSQL_INTEGRATION_CANCEL',
        });
        const replay = await firstServices.order.cancel(customer, {
            orderId: first.id,
            idempotencyKey: 'mysql-cancel-order',
            reason: 'MYSQL_INTEGRATION_CANCEL',
        });
        expect(replay.id).toBe(cancelled.id);

        const cancelledState = await readOrderState(orm!.em.fork(), first.id);
        expect(cancelledState.order.status).toBe(OrderStatus.CANCELLED);
        expect(cancelledState.item.stock).toBe(initialStock);
        expect(cancelledState.reservations[0].status).toBe(InventoryReservationStatus.RELEASED);
        expect(cancelledState.movements).toEqual([
            expect.objectContaining({ type: InventoryMovementType.RESERVATION, quantityDelta: -3 }),
            expect.objectContaining({
                type: InventoryMovementType.RELEASE,
                quantityDelta: 3,
                stockAfter: initialStock,
                reason: InventoryReservationStatus.RELEASED,
            }),
        ]);
        expect(cancelledState.histories.map(({ toStatus }) => toStatus)).toEqual([
            OrderStatus.PENDING,
            OrderStatus.CANCELLED,
        ]);
    }, 30_000);

    it('동일 Item 중복 라인의 합계로 재고를 판정하고 각 예약 원장을 순서대로 남긴다', async () => {
        const services = createServices(orm!.em.fork({ useContext: true }), passThroughLock());

        await expect(
            services.order.order(customer, {
                idempotencyKey: 'mysql-duplicate-lines-over-stock',
                items: [
                    { itemId, quantity: 13 },
                    { itemId, quantity: 13 },
                ],
            })
        ).rejects.toThrow('재고가 부족합니다.');
        expect(await orm!.em.fork().findOneOrFail(ItemEntity, itemId)).toMatchObject({ stock: initialStock });
        expect(await orm!.em.fork().count(OrderEntity, { idempotencyKey: 'mysql-duplicate-lines-over-stock' })).toBe(0);

        const placed = await services.order.order(customer, {
            idempotencyKey: 'mysql-duplicate-lines-valid',
            items: [
                { itemId, quantity: 2 },
                { itemId, quantity: 3 },
            ],
        });
        const state = await readOrderState(orm!.em.fork(), placed.id);
        expect(state.orderItems).toHaveLength(2);
        expect(state.reservations.map(({ quantity }) => quantity)).toEqual([2, 3]);
        expect(state.movements).toEqual([
            expect.objectContaining({
                type: InventoryMovementType.RESERVATION,
                quantityDelta: -2,
                stockAfter: initialStock - 2,
            }),
            expect.objectContaining({
                type: InventoryMovementType.RESERVATION,
                quantityDelta: -3,
                stockAfter: initialStock - 5,
            }),
        ]);
        expect(state.item.stock).toBe(initialStock - 5);
    }, 30_000);

    it('만료 배치는 한 주문의 모든 예약을 함께 복구하고 주문을 취소한다', async () => {
        const services = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await services.order.order(customer, {
            idempotencyKey: 'mysql-expiring-order',
            items: [
                { itemId, quantity: 2 },
                { itemId, quantity: 3 },
            ],
        });
        const expiresAt = new Date(placed.placedAt!.getTime() + 15 * 60 * 1000);

        const result = await services.orderExpiration.expireDueBatch(10, expiresAt);

        expect(result).toEqual({ selectedOrders: 1, expiredOrders: 1, failures: [] });
        const state = await readOrderState(orm!.em.fork(), placed.id);
        expect(state.order.status).toBe(OrderStatus.CANCELLED);
        expect(state.item.stock).toBe(initialStock);
        expect(state.reservations).toHaveLength(2);
        expect(state.reservations.every(({ status }) => status === InventoryReservationStatus.EXPIRED)).toBe(true);
        expect(
            state.movements.filter(
                ({ type, reason }) =>
                    type === InventoryMovementType.RELEASE && reason === InventoryReservationStatus.EXPIRED
            )
        ).toHaveLength(2);
        expect(state.histories.at(-1)).toMatchObject({
            toStatus: OrderStatus.CANCELLED,
            reason: 'INVENTORY_RESERVATION_EXPIRED',
        });
    }, 30_000);

    it('배송 생성은 같은 요청으로 수렴하고 진행 중인 배송은 전액 환불을 막는다', async () => {
        const services = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await services.order.order(customer, {
            idempotencyKey: 'mysql-fulfillment-idempotency-order',
            items: [{ itemId, quantity: 2 }],
        });
        const attempt = await services.payment.createAttempt(customer, {
            orderId: placed.id,
            provider: 'mysql-fulfillment-provider',
            idempotencyKey: 'mysql-fulfillment-attempt',
            providerPaymentId: 'mysql-fulfillment-payment',
        });
        await services.payment.capture(admin, {
            paymentAttemptId: attempt.attempt.id,
            idempotencyKey: 'mysql-fulfillment-capture',
            providerTransactionId: 'mysql-fulfillment-capture-transaction',
        });
        const command = {
            orderId: placed.id,
            idempotencyKey: 'mysql-idempotent-fulfillment',
            items: [{ orderItemId: placed.items[0].id, quantity: 1 }],
        };
        const [first, replay] = await Promise.all([
            createServices(orm!.em.fork({ useContext: true }), passThroughLock()).fulfillment.create(admin, command),
            createServices(orm!.em.fork({ useContext: true }), passThroughLock()).fulfillment.create(admin, command),
        ]);
        expect(replay.id).toBe(first.id);
        await expect(
            services.payment.refund(admin, {
                paymentAttemptId: attempt.attempt.id,
                amount: placed.totalPrice,
                idempotencyKey: 'mysql-fulfillment-full-refund',
                providerTransactionId: 'mysql-fulfillment-refund-transaction',
            })
        ).rejects.toBeInstanceOf(ConflictException);
        expect(await orm!.em.fork().count(FulfillmentEntity, { order: placed.id })).toBe(1);
    }, 30_000);

    it('마지막 분할 배송 두 건을 동시에 완료해도 주문을 한 번만 완료한다', async () => {
        const setup = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await setup.order.order(customer, {
            idempotencyKey: 'mysql-concurrent-delivery-order',
            items: [{ itemId, quantity: 2 }],
        });
        const attempt = await setup.payment.createAttempt(customer, {
            orderId: placed.id,
            provider: 'mysql-concurrent-delivery-provider',
            idempotencyKey: 'mysql-concurrent-delivery-attempt',
            providerPaymentId: 'mysql-concurrent-delivery-payment',
        });
        await setup.payment.capture(admin, {
            paymentAttemptId: attempt.attempt.id,
            idempotencyKey: 'mysql-concurrent-delivery-capture',
            providerTransactionId: 'mysql-concurrent-delivery-capture-transaction',
        });
        const first = await setup.fulfillment.create(admin, {
            orderId: placed.id,
            idempotencyKey: 'mysql-concurrent-delivery-first',
            items: [{ orderItemId: placed.items[0].id, quantity: 1 }],
        });
        const second = await setup.fulfillment.create(admin, {
            orderId: placed.id,
            idempotencyKey: 'mysql-concurrent-delivery-second',
            items: [{ orderItemId: placed.items[0].id, quantity: 1 }],
        });
        for (const fulfillment of [first, second]) {
            await setup.fulfillment.pack(admin, fulfillment.id);
            await setup.fulfillment.ship(admin, {
                fulfillmentId: fulfillment.id,
                carrier: 'mysql-carrier',
                trackingNumber: `mysql-concurrent-${fulfillment.id}`,
            });
        }

        let arrivals = 0;
        let release!: () => void;
        const bothDiscovered = new Promise<void>((resolve) => (release = resolve));
        const deliveryService = () => {
            const em = orm!.em.fork({ useContext: true });
            const orderRepository = em.getRepository(OrderEntity);
            const findOne = orderRepository.findOne.bind(orderRepository);
            vi.spyOn(orderRepository, 'findOne').mockImplementationOnce(async (where, options) => {
                if (++arrivals === 2) release();
                await bothDiscovered;
                return (await findOne(where, options)) as Awaited<ReturnType<typeof findOne>>;
            });
            return new FulfillmentService(em, orderRepository, em.getRepository(FulfillmentEntity));
        };
        await Promise.all([deliveryService().deliver(admin, first.id), deliveryService().deliver(admin, second.id)]);

        const state = await readOrderState(orm!.em.fork(), placed.id);
        expect(state.fulfillments.map(({ status }) => status)).toEqual([
            FulfillmentStatus.DELIVERED,
            FulfillmentStatus.DELIVERED,
        ]);
        expect(state.order.status).toBe(OrderStatus.COMPLETED);
        expect(state.histories.filter(({ toStatus }) => toStatus === OrderStatus.COMPLETED)).toHaveLength(1);
    }, 30_000);

    it('배송 생성과 전액 환불이 경합해도 둘 중 하나만 성공한다', async () => {
        const setup = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await setup.order.order(customer, {
            idempotencyKey: 'mysql-refund-fulfillment-race-order',
            items: [{ itemId, quantity: 1 }],
        });
        const attempt = await setup.payment.createAttempt(customer, {
            orderId: placed.id,
            provider: 'mysql-refund-fulfillment-race-provider',
            idempotencyKey: 'mysql-refund-fulfillment-race-attempt',
            providerPaymentId: 'mysql-refund-fulfillment-race-payment',
        });
        await setup.payment.capture(admin, {
            paymentAttemptId: attempt.attempt.id,
            idempotencyKey: 'mysql-refund-fulfillment-race-capture',
            providerTransactionId: 'mysql-refund-fulfillment-race-capture-transaction',
        });

        const creation = createServices(orm!.em.fork({ useContext: true }), passThroughLock()).fulfillment.create(
            admin,
            {
                orderId: placed.id,
                idempotencyKey: 'mysql-refund-fulfillment-race-create',
                items: [{ orderItemId: placed.items[0].id, quantity: 1 }],
            }
        );
        const refund = createServices(orm!.em.fork({ useContext: true }), passThroughLock()).payment.refund(admin, {
            paymentAttemptId: attempt.attempt.id,
            amount: placed.totalPrice,
            idempotencyKey: 'mysql-refund-fulfillment-race-refund',
            providerTransactionId: 'mysql-refund-fulfillment-race-refund-transaction',
        });
        const [creationResult, refundResult] = await Promise.allSettled([creation, refund]);

        expect([creationResult, refundResult].filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
        const rejected = [creationResult, refundResult].find(({ status }) => status === 'rejected');
        expect(rejected).toMatchObject({ reason: expect.any(ConflictException) });

        const state = await readOrderState(orm!.em.fork(), placed.id);
        if (creationResult.status === 'fulfilled') {
            expect(state.fulfillments).toHaveLength(1);
            expect(state.attempts[0].status).toBe(PaymentAttemptStatus.CAPTURED);
        } else {
            expect(state.fulfillments).toHaveLength(0);
            expect(state.attempts[0].status).toBe(PaymentAttemptStatus.REFUNDED);
        }
    }, 30_000);

    it('전액 환불 후 주문 취소가 CONSUMED 예약을 RETURN 원장으로 한 번만 복구한다', async () => {
        const services = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await services.order.order(customer, {
            idempotencyKey: 'mysql-refunded-order',
            items: [{ itemId, quantity: 2 }],
        });
        const attempt = await services.payment.createAttempt(customer, {
            orderId: placed.id,
            provider: 'mysql-refund-provider',
            method: 'CARD',
            idempotencyKey: 'mysql-refund-attempt',
            providerPaymentId: 'mysql-refund-payment',
        });
        await services.payment.capture(admin, {
            paymentAttemptId: attempt.attempt.id,
            idempotencyKey: 'mysql-refund-capture',
            providerTransactionId: 'mysql-refund-capture-transaction',
        });
        await services.payment.refund(admin, {
            paymentAttemptId: attempt.attempt.id,
            amount: placed.totalPrice,
            idempotencyKey: 'mysql-full-refund',
            providerTransactionId: 'mysql-full-refund-transaction',
        });

        const cancelCommand = {
            orderId: placed.id,
            idempotencyKey: 'mysql-refunded-order-cancel',
            reason: 'MYSQL_FULL_REFUND_CANCEL',
        };
        await services.order.cancel(customer, cancelCommand);
        await services.order.cancel(customer, cancelCommand);

        const state = await readOrderState(orm!.em.fork(), placed.id);
        expect(state.order.status).toBe(OrderStatus.CANCELLED);
        expect(state.item.stock).toBe(initialStock);
        expect(state.reservations).toEqual([
            expect.objectContaining({ status: InventoryReservationStatus.RELEASED, quantity: 2 }),
        ]);
        expect(state.movements).toEqual([
            expect.objectContaining({ type: InventoryMovementType.RESERVATION, quantityDelta: -2 }),
            expect.objectContaining({
                type: InventoryMovementType.RETURN,
                quantityDelta: 2,
                stockAfter: initialStock,
                reason: 'ORDER_CANCELLED_AFTER_REFUND',
            }),
        ]);
        expect(state.transactions.map(({ type }) => type)).toEqual([
            PaymentTransactionType.CAPTURE,
            PaymentTransactionType.REFUND,
        ]);
        expect(state.histories.map(({ toStatus }) => toStatus)).toEqual([
            OrderStatus.PENDING,
            OrderStatus.CONFIRMED,
            OrderStatus.CANCELLED,
        ]);
    }, 30_000);

    it('Catalog이 Item을 soft-delete한 후에도 주문 취소가 예약 재고를 복구한다', async () => {
        const services = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await services.order.order(customer, {
            idempotencyKey: 'mysql-soft-deleted-item-order',
            items: [{ itemId, quantity: 1 }],
        });
        const catalogEm = orm!.em.fork({ useContext: true });
        const item = await catalogEm.findOneOrFail(ItemEntity, itemId, { populate: ['product'] });
        await new ProductCommandService(catalogEm, catalogSearchWriteEffects).deleteItem(seller, {
            productId: item.product.id,
            itemId,
            expectedRevision: item.product.revision,
            reason: 'MYSQL_SOFT_DELETE_AFTER_RESERVATION',
        });

        await services.order.cancel(customer, {
            orderId: placed.id,
            idempotencyKey: 'mysql-soft-deleted-item-cancel',
        });

        const state = await readOrderState(orm!.em.fork(), placed.id);
        expect(state.order.status).toBe(OrderStatus.CANCELLED);
        expect(state.item).toMatchObject({ stock: initialStock });
        expect(state.item.deletedAt).not.toBeNull();
        expect(state.reservations[0].status).toBe(InventoryReservationStatus.RELEASED);
    }, 30_000);

    it('동시 결제 시도 생성을 provider 멱등성 키의 한 행으로 수렴시킨다', async () => {
        const placement = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await placement.order.order(customer, {
            idempotencyKey: 'mysql-concurrent-payment-order',
            items: [{ itemId, quantity: 1 }],
        });
        const command = {
            orderId: placed.id,
            provider: 'mysql-concurrent-provider',
            method: 'CARD',
            idempotencyKey: 'mysql-concurrent-attempt',
            providerPaymentId: 'mysql-concurrent-payment',
        };
        const first = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const second = createServices(orm!.em.fork({ useContext: true }), passThroughLock());

        const [left, right] = await Promise.all([
            first.payment.createAttempt(customer, command),
            second.payment.createAttempt(customer, command),
        ]);

        expect(right.attempt.id).toBe(left.attempt.id);
        expect(
            await orm!.em.fork().count(PaymentAttemptEntity, {
                provider: command.provider,
                idempotencyKey: command.idempotencyKey,
            })
        ).toBe(1);
        await expect(
            createServices(orm!.em.fork({ useContext: true }), passThroughLock()).payment.createAttempt(customer, {
                ...command,
                idempotencyKey: 'mysql-conflicting-attempt',
            })
        ).rejects.toBeInstanceOf(ConflictException);
        expect(
            await orm!.em.fork().count(PaymentAttemptEntity, {
                provider: command.provider,
                providerPaymentId: command.providerPaymentId,
            })
        ).toBe(1);
    }, 30_000);

    it.each([
        ['같은 멱등성 키', false],
        ['같은 provider 거래 ID', true],
    ])(
        '커밋 전 발견 조회를 한 매입 재시도는 %s를 현재 읽기로 찾는다',
        async (_case, differentKey) => {
            const placement = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
            const placed = await placement.order.order(customer, {
                idempotencyKey: 'mysql-capture-race-order',
                items: [{ itemId, quantity: 1 }],
            });
            const { attempt } = await placement.payment.createAttempt(customer, {
                orderId: placed.id,
                provider: 'mysql-capture-race-provider',
                idempotencyKey: 'mysql-capture-race-attempt',
                providerPaymentId: 'mysql-capture-race-payment',
            });
            const command = {
                paymentAttemptId: attempt.id,
                idempotencyKey: 'mysql-capture-race-key',
                providerTransactionId: 'mysql-capture-race-transaction',
            };
            let firstInserted!: () => void;
            const inserted = new Promise<void>((resolve) => (firstInserted = resolve));
            let releaseFirst!: () => void;
            const release = new Promise<void>((resolve) => (releaseFirst = resolve));
            const firstEm = orm!.em.fork({ useContext: true });
            const firstCapture = firstEm.transactional(
                async (tx) => {
                    const result = await createServices(tx, passThroughLock()).payment.capture(admin, command);
                    await tx.flush();
                    firstInserted();
                    await release;
                    return result;
                },
                { isolationLevel: IsolationLevel.REPEATABLE_READ }
            );
            const secondEm = orm!.em.fork({ useContext: true });
            let secondDiscovered!: () => void;
            const discovered = new Promise<void>((resolve) => (secondDiscovered = resolve));
            let replay: ReturnType<PaymentService['capture']> | undefined;
            try {
                await Promise.race([
                    inserted,
                    firstCapture.then(() => {
                        throw new Error('First capture committed before the barrier');
                    }),
                ]);
                replay = secondEm.transactional(
                    async (tx) => {
                        const attemptRepository = tx.getRepository(PaymentAttemptEntity);
                        const originalFindOne = attemptRepository.findOne.bind(attemptRepository);
                        vi.spyOn(attemptRepository, 'findOne').mockImplementationOnce(async (...args) => {
                            const found = await Reflect.apply(originalFindOne, attemptRepository, args);
                            secondDiscovered();
                            return found;
                        });
                        return createServices(tx, passThroughLock()).payment.capture(admin, {
                            ...command,
                            idempotencyKey: differentKey ? 'mysql-capture-race-replay-key' : command.idempotencyKey,
                        });
                    },
                    { isolationLevel: IsolationLevel.REPEATABLE_READ }
                );
                await Promise.race([
                    discovered,
                    replay.then(() => {
                        throw new Error('Replay finished before discovery');
                    }),
                ]);
                releaseFirst();

                const [first, second] = await Promise.all([firstCapture, replay]);
                expect(second.transaction?.id).toBe(first.transaction?.id);
                expect(await orm!.em.fork().count(PaymentTransactionEntity, { paymentAttempt: attempt.id })).toBe(1);
            } finally {
                releaseFirst();
                await Promise.allSettled([firstCapture, ...(replay ? [replay] : [])]);
            }
        },
        30_000
    );

    it('새 EntityManager에서도 동일 Webhook을 inbox와 매입 거래 한 행으로 수렴시킨다', async () => {
        const placement = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const placed = await placement.order.order(customer, {
            idempotencyKey: 'mysql-webhook-order',
            items: [{ itemId, quantity: 1 }],
        });
        await placement.payment.createAttempt(customer, {
            orderId: placed.id,
            provider: 'mysql-webhook-provider',
            idempotencyKey: 'mysql-webhook-attempt',
            providerPaymentId: 'mysql-webhook-payment',
        });

        const { webhook } = createServices(orm!.em.fork({ useContext: true }), passThroughLock());
        const receivedCommand = {
            provider: 'mysql-webhook-provider',
            providerEventId: 'mysql-webhook-event',
            providerPaymentId: 'mysql-webhook-payment',
            payloadHash: 'a'.repeat(64),
        };
        const received = await webhook.receiveWebhook(receivedCommand);
        const receivedReplay = await webhook.receiveWebhook(receivedCommand);
        expect(receivedReplay.event.id).toBe(received.event.id);

        const processedCommand = {
            ...receivedCommand,
            outcome: PaymentWebhookOutcome.CAPTURED,
            providerTransactionId: 'mysql-webhook-capture',
        };
        const processed = await webhook.processWebhook(processedCommand);
        const processedReplay = await webhook.processWebhook(processedCommand);
        expect(processedReplay.event.id).toBe(processed.event.id);
        expect(processedReplay.transaction?.id).toBe(processed.transaction?.id);

        const state = await readOrderState(orm!.em.fork(), placed.id);
        expect(state.order.status).toBe(OrderStatus.CONFIRMED);
        expect(state.reservations[0].status).toBe(InventoryReservationStatus.CONSUMED);
        expect(state.transactions).toHaveLength(1);
        expect(state.transactions[0].type).toBe(PaymentTransactionType.CAPTURE);
        expect(compareMoney(state.transactions[0].amount, placed.totalPrice)).toBe(0);
        const events = await orm!.em.fork().find(PaymentWebhookEventEntity, {
            provider: receivedCommand.provider,
            providerEventId: receivedCommand.providerEventId,
        });
        expect(events.map(({ status }) => status)).toEqual([PaymentWebhookEventStatus.PROCESSED]);
    }, 30_000);
});

const createServices = (em: EntityManager, distributedLock: DistributedLockService) => {
    const inventory = new InventoryService(
        em,
        em.getRepository(ItemEntity),
        em.getRepository(InventoryReservationEntity),
        em.getRepository(InventoryMovementEntity)
    );
    const payment = new PaymentService(
        em,
        em.getRepository(OrderEntity),
        em.getRepository(PaymentAttemptEntity),
        em.getRepository(PaymentTransactionEntity),
        inventory
    );
    return {
        inventory,
        order: new OrderService(
            em,
            em.getRepository(ItemEntity),
            em.getRepository(MemberEntity),
            em.getRepository(OrderEntity),
            inventory,
            distributedLock
        ),
        orderExpiration: new OrderExpirationService(em, em.getRepository(InventoryReservationEntity), inventory),
        payment,
        webhook: new PaymentWebhookService(
            em,
            em.getRepository(PaymentAttemptEntity),
            em.getRepository(PaymentTransactionEntity),
            em.getRepository(PaymentWebhookEventEntity),
            payment
        ),
        fulfillment: new FulfillmentService(em, em.getRepository(OrderEntity), em.getRepository(FulfillmentEntity)),
    };
};

const readOrderState = async (em: EntityManager, orderId: bigint) => {
    const order = await em.findOneOrFail(OrderEntity, { id: orderId });
    const orderItems = await em.find(
        OrderItemEntity,
        { order: orderId },
        { populate: ['item'], orderBy: { id: 'asc' } }
    );
    const item = await em.findOneOrFail(ItemEntity, { id: orderItems[0].item.id });
    const reservations = await em.find(
        InventoryReservationEntity,
        { orderItem: { order: orderId } },
        { orderBy: { id: 'asc' } }
    );
    const reservationIds = new Set(reservations.map(({ id }) => id.toString()));
    const movements = (await em.find(InventoryMovementEntity, { item: item.id }, { orderBy: { id: 'asc' } })).filter(
        ({ referenceType, referenceId }) =>
            referenceId === order.orderNumber ||
            (referenceType === 'INVENTORY_RESERVATION' && referenceId != null && reservationIds.has(referenceId))
    );
    return {
        order,
        orderItems,
        item,
        reservations,
        movements,
        attempts: await em.find(PaymentAttemptEntity, { order: orderId }, { orderBy: { id: 'asc' } }),
        transactions: await em.find(
            PaymentTransactionEntity,
            { paymentAttempt: { order: orderId } },
            { orderBy: { id: 'asc' } }
        ),
        fulfillments: await em.find(FulfillmentEntity, { order: orderId }, { orderBy: { id: 'asc' } }),
        histories: await em.find(OrderStatusHistoryEntity, { order: orderId }, { orderBy: { id: 'asc' } }),
    };
};

interface DeliverParams {
    readonly fulfillmentService: FulfillmentService;
    readonly actor: JwtPayload;
    readonly fulfillmentId: bigint;
    readonly trackingNumber: string;
}

const deliver = async ({ fulfillmentService, actor, fulfillmentId, trackingNumber }: DeliverParams): Promise<void> => {
    await fulfillmentService.pack(actor, fulfillmentId);
    await fulfillmentService.ship(actor, { fulfillmentId, carrier: 'mysql-carrier', trackingNumber });
    await fulfillmentService.deliver(actor, fulfillmentId);
};

const passThroughLock = (): DistributedLockService => {
    return {
        run: <T>(_resources: readonly string[], task: () => Promise<T>) => task(),
    } as unknown as DistributedLockService;
};

const concurrentPassThroughLock = (participants: number): DistributedLockService => {
    let arrivals = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    return {
        run: async <T>(_resources: readonly string[], task: () => Promise<T>) => {
            arrivals += 1;
            if (arrivals === participants) release?.();
            await gate;
            return task();
        },
    } as unknown as DistributedLockService;
};

const seedDatabase = async (em: EntityManager): Promise<void> => {
    const previousPassword = process.env.DEMO_SEED_PASSWORD;
    const previousSecret = process.env.SECRET;
    process.env.DEMO_SEED_PASSWORD = 'mysql-integration-password';
    process.env.SECRET = 'mysql-integration-secret';
    try {
        await new DatabaseSeeder().run(em);
    } finally {
        restoreEnvironment('DEMO_SEED_PASSWORD', previousPassword);
        restoreEnvironment('SECRET', previousSecret);
    }
};

const restoreEnvironment = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
};
