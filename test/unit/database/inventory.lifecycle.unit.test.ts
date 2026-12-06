import {
    Collection,
    EntityManager,
    type EntityRepository,
    LockMode,
    RequestContext,
    type TransactionOptions,
} from '@mikro-orm/core';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import { describe, expect, it, vi } from 'vitest';
import { ItemEntity } from '~/api/catalog/domain/entity/item.entity.js';
import { ProductEntity } from '~/api/catalog/domain/entity/product.entity.js';
import { InventoryService } from '~/api/inventory/application/inventory.service.js';
import { InventoryMovementType } from '~/api/inventory/domain/entity/inventory-movement-type.js';
import { InventoryMovementEntity } from '~/api/inventory/domain/entity/inventory-movement.entity.js';
import { InventoryReservationStatus } from '~/api/inventory/domain/entity/inventory-reservation-status.js';
import { InventoryReservationEntity } from '~/api/inventory/domain/entity/inventory-reservation.entity.js';
import { InventoryReservationConflict } from '~/api/inventory/domain/inventory-reservation-conflict.error.js';
import { MemberEntity } from '~/api/member/domain/entity/member.entity.js';
import { OrderItemEntity } from '~/api/order/domain/entity/order-item.entity.js';
import { OrderStatus } from '~/api/order/domain/entity/order-status.js';
import { OrderEntity } from '~/api/order/domain/entity/order.entity.js';

const NOW = new Date('2026-09-04T00:00:00.000Z');
const EXPIRES_AT = new Date('2026-09-04T00:15:00.000Z');

describe('재고 lifecycle', () => {
    it('주문 배치 시 조건부 차감, 예약, 불변 원장을 함께 만든다', async () => {
        const item = createItem(5);
        const orderItem = createOrderItem(item, 2);
        const persist = vi.fn();
        const { service, refresh } = createService(item, { persist });

        const result = await service.reserveForPlacement(
            { orderItem, expiresAt: EXPIRES_AT, idempotencyKey: 'order:one:line:0:reserve', orderNumber: 'order-one' },
            NOW
        );

        expect(refresh).toHaveBeenCalledWith(item, {
            connectionType: 'write',
            lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        expect(item.stock).toBe(3);
        expect(result.reservation).toMatchObject({
            orderItem,
            quantity: 2,
            status: InventoryReservationStatus.RESERVED,
            expiresAt: EXPIRES_AT,
        });
        expect(result.movement).toMatchObject({
            item,
            itemSku: 'sku-1',
            type: InventoryMovementType.RESERVATION,
            quantityDelta: -2,
            stockAfter: 3,
            idempotencyKey: 'order:one:line:0:reserve',
            referenceType: 'ORDER',
            referenceId: 'order-one',
        });
        expect(persist).toHaveBeenCalledWith([result.reservation, result.movement]);
    });

    it('조건부 차감 실패 시 예약과 원장을 만들지 않는다', async () => {
        const item = createItem(1);
        const orderItem = createOrderItem(item, 2);
        const persist = vi.fn();
        const { service } = createService(item, { persist });

        await expect(
            service.reserveForPlacement(
                {
                    orderItem,
                    expiresAt: EXPIRES_AT,
                    idempotencyKey: 'order:one:line:0:reserve',
                    orderNumber: 'order-one',
                },
                NOW
            )
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(item.stock).toBe(1);
        expect(orderItem.inventoryReservation).toBeUndefined();
        expect(persist).not.toHaveBeenCalled();
    });

    it('같은 Item의 중복 주문 라인을 한 번만 lock하고 누적 재고로 예약한다', async () => {
        const item = createItem(5);
        const persist = vi.fn();
        const { service, refresh } = createService(item, { persist });
        const first = createOrderItem(item, 2);
        const second = createOrderItem(item, 3);

        const results = await service.reserveForPlacementBatch(
            {
                lines: [
                    { orderItem: first, idempotencyKey: 'reserve-line-1' },
                    { orderItem: second, idempotencyKey: 'reserve-line-2' },
                ],
                expiresAt: EXPIRES_AT,
                orderNumber: 'order-duplicate-lines',
            },
            NOW
        );

        expect(refresh).toHaveBeenCalledTimes(1);
        expect(item.stock).toBe(0);
        expect(results.map(({ movement }) => movement?.stockAfter)).toEqual([3, 0]);
        expect(persist).toHaveBeenCalledTimes(2);
    });

    it('같은 Item의 중복 라인 합계가 재고를 넘으면 일부 차감 없이 거부한다', async () => {
        const item = createItem(4);
        const persist = vi.fn();
        const { service } = createService(item, { persist });

        await expect(
            service.reserveForPlacementBatch(
                {
                    lines: [
                        { orderItem: createOrderItem(item, 2), idempotencyKey: 'reserve-over-line-1' },
                        { orderItem: createOrderItem(item, 3), idempotencyKey: 'reserve-over-line-2' },
                    ],
                    expiresAt: EXPIRES_AT,
                    orderNumber: 'order-over-stock',
                },
                NOW
            )
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(item.stock).toBe(4);
        expect(persist).not.toHaveBeenCalled();
    });

    it('예약은 소비하거나 한 번만 복구할 수 있고 종료된 예약의 새 전이와 만료 전 만료 처리를 거부한다', () => {
        const consumable = InventoryReservationEntity.reserve(createOrderItem(createItem(5), 2), EXPIRES_AT, NOW);
        expect(consumable.isConsumableAt(new Date('2026-09-04T00:14:59.999Z'))).toBe(true);
        expect(consumable.isConsumableAt(EXPIRES_AT)).toBe(false);
        expect(consumable.consume(new Date('2026-09-04T00:10:00.000Z'))).toBe(true);
        expect(consumable.isConsumableAt(new Date('2026-09-04T00:10:00.000Z'))).toBe(false);
        expect(consumable.consume(new Date('2026-09-04T00:11:00.000Z'))).toBe(false);
        expect(() => consumable.release()).toThrow(
            new InventoryReservationConflict('CONSUMED 재고 예약은 복구할 수 없습니다.')
        );

        const expirable = InventoryReservationEntity.reserve(createOrderItem(createItem(5), 2), EXPIRES_AT, NOW);
        expect(() => expirable.expire(new Date('2026-09-04T00:14:59.999Z'))).toThrow(
            new InventoryReservationConflict('아직 만료되지 않은 재고 예약입니다.')
        );
        expirable.expire(EXPIRES_AT);
        expect(() => expirable.expire(new Date('2026-09-04T00:20:00.000Z'))).toThrow(
            new InventoryReservationConflict('EXPIRED 재고 예약은 복구할 수 없습니다.')
        );
        expect(() => expirable.consume(NOW)).toThrow(
            new InventoryReservationConflict('EXPIRED 재고 예약은 소비할 수 없습니다.')
        );
        expect(expirable.status).toBe(InventoryReservationStatus.EXPIRED);
        expect(expirable.releasedAt).toBe(EXPIRES_AT);
    });

    it('예약 해제는 재고와 RELEASE 원장을 정확히 한 번 복구한다', async () => {
        const { item, reservation } = createReservation();
        let storedMovement: InventoryMovementEntity | null = null;
        const persistence = createReservationService(
            reservation,
            () => storedMovement,
            (entity) => {
                if (entity instanceof InventoryMovementEntity) {
                    entity.id = 80n;
                    storedMovement = entity;
                }
            }
        );
        reservation.orderItem.order.status = OrderStatus.CANCELLED;

        const first = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.release(
                { memberId: 1n, role: 'ADMIN' },
                { reservationId: reservation.id, idempotencyKey: 'release-1' },
                NOW
            )
        );
        const replay = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.release(
                { memberId: 1n, role: 'ADMIN' },
                { reservationId: reservation.id, idempotencyKey: 'release-1' },
                NOW
            )
        );

        expect(replay.movement).toBe(first.movement);
        expect(item.stock).toBe(5);
        expect(reservation.status).toBe(InventoryReservationStatus.RELEASED);
        expect(first.movement).toMatchObject({
            type: InventoryMovementType.RELEASE,
            quantityDelta: 2,
            stockAfter: 5,
            reason: InventoryReservationStatus.RELEASED,
        });
        expect(persistence.persist).toHaveBeenCalledTimes(1);
    });

    it('만료 복구는 아직 유효한 예약을 거절하고 만료된 예약만 EXPIRED 원장으로 한 번 복구한다', async () => {
        const { item, reservation } = createReservation();
        let storedMovement: InventoryMovementEntity | null = null;
        const persistence = createReservationService(
            reservation,
            () => storedMovement,
            (entity) => {
                if (entity instanceof InventoryMovementEntity) {
                    entity.id = 80n;
                    storedMovement = entity;
                }
            }
        );

        await expect(
            persistence.service.restoreForExpiration(reservation, 'expire-early', new Date('2026-09-04T00:14:59.999Z'))
        ).rejects.toThrow('아직 만료되지 않은 재고 예약');
        expect(item.stock).toBe(3);
        expect(reservation.status).toBe(InventoryReservationStatus.RESERVED);

        const first = await persistence.service.restoreForExpiration(reservation, 'expire-due', EXPIRES_AT);
        const replay = await persistence.service.restoreForExpiration(reservation, 'expire-due', EXPIRES_AT);

        expect(replay.movement).toBe(first.movement);
        expect(item.stock).toBe(5);
        expect(reservation.status).toBe(InventoryReservationStatus.EXPIRED);
        expect(first.movement).toMatchObject({
            type: InventoryMovementType.RELEASE,
            quantityDelta: 2,
            stockAfter: 5,
            reason: InventoryReservationStatus.EXPIRED,
        });
        expect(persistence.persist).toHaveBeenCalledTimes(1);
    });

    it('만료 복구는 소비되거나 해제된 예약을 거절한다', async () => {
        const { item, reservation } = createReservation();
        const persistence = createReservationService(reservation, () => null);
        reservation.release(NOW);

        await expect(
            persistence.service.restoreForExpiration(reservation, 'expire-released', EXPIRES_AT)
        ).rejects.toThrow('RELEASED 재고 예약은 복구할 수 없습니다.');
        expect(item.stock).toBe(3);
        expect(persistence.persist).not.toHaveBeenCalled();
    });

    it('종료된 예약은 새 멱등성 키의 복구 요청을 Conflict로 거절하고 재고를 다시 늘리지 않는다', async () => {
        const { item, reservation } = createReservation();
        const persistence = createReservationService(reservation, () => null);

        await persistence.service.restoreForExpiration(reservation, 'expire-first', EXPIRES_AT);
        await expect(
            persistence.service.restoreForExpiration(reservation, 'expire-second', EXPIRES_AT)
        ).rejects.toThrow(new ConflictException('EXPIRED 재고 예약은 복구할 수 없습니다.'));

        expect(item.stock).toBe(5);
        expect(reservation.status).toBe(InventoryReservationStatus.EXPIRED);
        expect(persistence.persist).toHaveBeenCalledTimes(1);
    });

    it('만료 replay 조회는 같은 복구 원장만 돌려주고 다른 요청의 키는 거절한다', async () => {
        const { item, reservation } = createReservation();
        let storedMovement: InventoryMovementEntity | null = null;
        const persistence = createReservationService(
            reservation,
            () => storedMovement,
            (entity) => {
                if (entity instanceof InventoryMovementEntity) {
                    entity.id = 80n;
                    storedMovement = entity;
                }
            }
        );

        await expect(persistence.service.findExpirationReplay(reservation, 'expire-due')).resolves.toBeNull();
        const { movement } = await persistence.service.restoreForExpiration(reservation, 'expire-due', EXPIRES_AT);
        await expect(persistence.service.findExpirationReplay(reservation, 'expire-due')).resolves.toBe(movement);

        storedMovement = InventoryMovementEntity.record({
            item,
            type: InventoryMovementType.RECEIPT,
            quantityDelta: 1,
            stockAfter: 6,
            idempotencyKey: 'expire-due',
        });
        await expect(persistence.service.findExpirationReplay(reservation, 'expire-due')).rejects.toThrow(
            '다른 요청에 사용'
        );
    });

    it('결제에서 만료된 예약을 소비하면 상태를 바꾸지 않고 Conflict로 번역한다', () => {
        const { reservation } = createReservation();
        const persistence = createReservationService(reservation, () => null);

        expect(() => persistence.service.consumeForPayment(reservation, EXPIRES_AT)).toThrow(ConflictException);
        expect(reservation.status).toBe(InventoryReservationStatus.RESERVED);
    });

    it('호출자 트랜잭션이 없으면 예약 생성, 결제 소비, 취소 복구, 만료 복구를 모두 거부한다', async () => {
        const { item, reservation } = createReservation();
        const service = new InventoryService(
            { isInTransaction: () => false } as EntityManager,
            {} as EntityRepository<ItemEntity>,
            {} as EntityRepository<InventoryReservationEntity>,
            {} as EntityRepository<InventoryMovementEntity>
        );

        await expect(
            service.reserveForPlacement(
                {
                    orderItem: reservation.orderItem,
                    expiresAt: EXPIRES_AT,
                    idempotencyKey: 'without-transaction',
                    orderNumber: 'order',
                },
                NOW
            )
        ).rejects.toThrow('caller transaction');
        expect(() => service.consumeForPayment(reservation, NOW)).toThrow('caller transaction');
        await expect(service.releaseForCancellation(reservation, 'without-transaction', NOW)).rejects.toThrow(
            'caller transaction'
        );
        await expect(service.restoreForExpiration(reservation, 'without-transaction', EXPIRES_AT)).rejects.toThrow(
            'caller transaction'
        );
        expect(item.stock).toBe(3);
        expect(reservation.status).toBe(InventoryReservationStatus.RESERVED);
    });

    it('원장 생성 시 0 수량과 불완전한 외부 참조를 거부한다', () => {
        const item = createItem(5);
        const record = (overrides: Partial<Parameters<typeof InventoryMovementEntity.record>[0]> = {}) =>
            InventoryMovementEntity.record({
                item,
                type: InventoryMovementType.ADJUSTMENT,
                quantityDelta: 1,
                stockAfter: 6,
                idempotencyKey: 'adjust-1',
                ...overrides,
            });

        expect(() => record({ quantityDelta: 0 })).toThrow(RangeError);
        expect(() => record({ quantityDelta: 2_147_483_648 })).toThrow(RangeError);
        expect(() => record({ quantityDelta: -2_147_483_649 })).toThrow(RangeError);
        expect(() => record({ stockAfter: 2_147_483_648 })).toThrow(RangeError);
        expect(() => record({ referenceType: 'ORDER' })).toThrow('참조 유형과 ID는 함께 지정해야 합니다.');
    });

    it('판매자 재고 조정을 item 범위 멱등성 키로 한 번만 반영한다', async () => {
        const item = createItem(5);
        let storedMovement: InventoryMovementEntity | null = null;
        const persistence = createTransactionalService(
            item,
            () => storedMovement,
            (entity) => {
                if (entity instanceof InventoryMovementEntity) {
                    entity.id = 70n;
                    storedMovement = entity;
                }
            }
        );
        const command = {
            itemId: item.id,
            type: InventoryMovementType.ADJUSTMENT,
            quantityDelta: -2,
            reason: '재고 실사',
            idempotencyKey: 'adjust-1',
        } as const;

        const first = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.adjust({ memberId: 2n, role: 'SELLER' }, command, NOW)
        );

        expect(persistence.findItem).toHaveBeenNthCalledWith(
            1,
            { id: item.id, deletedAt: null },
            { populate: ['product'], connectionType: 'write' }
        );
        expect(persistence.findProduct).toHaveBeenCalledWith(
            ProductEntity,
            { id: item.product.id, deletedAt: null },
            {
                populate: ['seller'],
                connectionType: 'write',
                lockMode: LockMode.PESSIMISTIC_WRITE,
                refresh: true,
            }
        );
        expect(persistence.findItem).toHaveBeenNthCalledWith(
            2,
            { id: item.id, product: item.product.id, deletedAt: null },
            {
                connectionType: 'write',
                lockMode: LockMode.PESSIMISTIC_WRITE,
                refresh: true,
            }
        );
        expect(persistence.findProduct.mock.invocationCallOrder[0]).toBeLessThan(
            persistence.findItem.mock.invocationCallOrder[1]
        );
        const replay = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.adjust({ memberId: 2n, role: 'SELLER' }, command, NOW)
        );

        expect(replay).toBe(first);
        expect(item.stock).toBe(3);
        expect(first).toMatchObject({
            type: InventoryMovementType.ADJUSTMENT,
            quantityDelta: -2,
            stockAfter: 3,
            reason: '재고 실사',
        });
        expect(persistence.persist).toHaveBeenCalledTimes(1);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.adjust({ memberId: 2n, role: 'SELLER' }, { ...command, quantityDelta: 1 }, NOW)
            )
        ).rejects.toThrow('다른 요청에 사용');
        expect(item.stock).toBe(3);
    });

    it('재고 조정 결과가 음수가 되거나 입고 수량이 음수이면 거부한다', async () => {
        const item = createItem(1);
        const persistence = createTransactionalService(item, () => null);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.adjust(
                    { memberId: 1n, role: 'ADMIN' },
                    {
                        itemId: item.id,
                        type: InventoryMovementType.ADJUSTMENT,
                        quantityDelta: -2,
                        reason: '재고 실사',
                        idempotencyKey: 'adjust-underflow',
                    },
                    NOW
                )
            )
        ).rejects.toThrow('0 이상 2147483647 이하의 정수');
        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.adjust(
                    { memberId: 1n, role: 'ADMIN' },
                    {
                        itemId: item.id,
                        type: InventoryMovementType.RECEIPT,
                        quantityDelta: -1,
                        reason: '잘못된 입고',
                        idempotencyKey: 'receipt-negative',
                    },
                    NOW
                )
            )
        ).rejects.toThrow('입고와 반품 수량은 양수');
        expect(item.stock).toBe(1);
        expect(persistence.persist).not.toHaveBeenCalled();
    });

    it('재고 조정과 예약 복구가 signed INT 상한을 넘으면 원본 상태를 유지한다', async () => {
        const adjustmentItem = createItem(2_147_483_647);
        const adjustment = createTransactionalService(adjustmentItem, () => null);

        await expect(
            RequestContext.create(adjustment.requestContextSource, () =>
                adjustment.service.adjust(
                    { memberId: 1n, role: 'ADMIN' },
                    {
                        itemId: adjustmentItem.id,
                        type: InventoryMovementType.RECEIPT,
                        quantityDelta: 1,
                        reason: '상한 검증',
                        idempotencyKey: 'adjust-overflow',
                    },
                    NOW
                )
            )
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(adjustmentItem.stock).toBe(2_147_483_647);

        const { item, reservation } = createReservation();
        item.stock = 2_147_483_647;
        reservation.orderItem.order.status = OrderStatus.CANCELLED;
        const restoration = createReservationService(reservation, () => null);

        await expect(
            RequestContext.create(restoration.requestContextSource, () =>
                restoration.service.release(
                    { memberId: 1n, role: 'ADMIN' },
                    { reservationId: reservation.id, idempotencyKey: 'release-overflow' },
                    NOW
                )
            )
        ).rejects.toBeInstanceOf(ConflictException);
        expect(item.stock).toBe(2_147_483_647);
        expect(reservation.status).toBe(InventoryReservationStatus.RESERVED);
        expect(restoration.persist).not.toHaveBeenCalled();
    });

    it('판매자는 자신의 상품 품목만 재고를 조정할 수 있다', async () => {
        const item = createItem(5);
        const persistence = createTransactionalService(item, () => null);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.adjust(
                    { memberId: 999n, role: 'SELLER' },
                    {
                        itemId: item.id,
                        type: InventoryMovementType.ADJUSTMENT,
                        quantityDelta: 1,
                        reason: '타 판매자 재고 조정',
                        idempotencyKey: 'adjust-other-seller',
                    },
                    NOW
                )
            )
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(item.stock).toBe(5);
        expect(persistence.persist).not.toHaveBeenCalled();
    });

    it('품목이 soft-delete된 후에도 취소된 주문의 예약 재고를 복구한다', async () => {
        const { item, reservation } = createReservation();
        item.deletedAt = new Date('2026-09-04T00:01:00.000Z');
        reservation.orderItem.order.status = OrderStatus.CANCELLED;
        const persistence = createReservationService(reservation, () => null);

        const result = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.release(
                { memberId: 1n, role: 'ADMIN' },
                { reservationId: reservation.id, idempotencyKey: 'release-deleted-item' },
                NOW
            )
        );

        expect(persistence.findItem).toHaveBeenCalledWith(
            { id: item.id },
            expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        );
        expect(item.stock).toBe(5);
        expect(result.movement?.stockAfter).toBe(5);
    });
});

const createService = (
    item: ItemEntity,
    entityManagerOverrides: { readonly persist: ReturnType<typeof vi.fn> }
): { service: InventoryService; refresh: ReturnType<typeof vi.fn> } => {
    const refresh = vi.fn(async (entity: ItemEntity) => entity);
    const entityManager = {
        ...entityManagerOverrides,
        refresh,
        isInTransaction: () => true,
    } as unknown as EntityManager;
    return {
        service: new InventoryService(
            entityManager,
            { findOne: vi.fn(async () => item) } as unknown as EntityRepository<ItemEntity>,
            {} as EntityRepository<InventoryReservationEntity>,
            {
                findOne: vi.fn<() => Promise<null>>().mockResolvedValue(null),
            } as unknown as EntityRepository<InventoryMovementEntity>
        ),
        refresh,
    };
};

const createItem = (stock: number): ItemEntity => {
    return {
        id: 1n,
        sku: 'sku-1',
        stock,
        deletedAt: null,
        product: { id: 10n, deletedAt: null, seller: { id: 2n } },
    } as ItemEntity;
};

const createTransactionalService = (
    item: ItemEntity,
    findMovement: () => InventoryMovementEntity | null,
    onPersist: (entity: object) => void = () => undefined
) => {
    const persist = vi.fn(onPersist);
    const entityManager = Object.assign(Object.create(EntityManager.prototype), {
        persist,
        isInTransaction: () => true,
    }) as EntityManager;
    const findProduct = vi.fn(async () => item.product as ProductEntity);
    entityManager.findOne = findProduct as unknown as EntityManager['findOne'];
    const transactional = vi.fn<
        (work: (entityManager: EntityManager) => Promise<unknown>, options?: TransactionOptions) => Promise<unknown>
    >(async (work) => work(entityManager));
    entityManager.transactional = transactional as unknown as EntityManager['transactional'];
    const requestContextSource = {
        name: 'default',
        fork: vi.fn(() => entityManager),
    } as unknown as EntityManager;
    const findItem = vi.fn(async () => item);
    const service = new InventoryService(
        entityManager,
        { findOne: findItem } as unknown as EntityRepository<ItemEntity>,
        {} as EntityRepository<InventoryReservationEntity>,
        { findOne: vi.fn(async () => findMovement()) } as unknown as EntityRepository<InventoryMovementEntity>
    );

    return { service, persist, requestContextSource, findItem, findProduct };
};

const createReservationService = (
    reservationOrReservations: InventoryReservationEntity | readonly InventoryReservationEntity[],
    findMovement: () => InventoryMovementEntity | null,
    onPersist: (entity: object) => void = () => undefined
) => {
    const reservations = Array.isArray(reservationOrReservations)
        ? reservationOrReservations
        : [reservationOrReservations];
    const reservation = reservations[0];
    const persist = vi.fn(onPersist);
    const entityManager = Object.assign(Object.create(EntityManager.prototype), {
        persist,
        isInTransaction: () => true,
    }) as EntityManager;
    entityManager.lock = vi.fn(async () => undefined) as unknown as EntityManager['lock'];
    entityManager.refresh = vi.fn(async (entity) => entity) as unknown as EntityManager['refresh'];
    const transactional = vi.fn<
        (work: (entityManager: EntityManager) => Promise<unknown>, options?: TransactionOptions) => Promise<unknown>
    >(async (work) => work(entityManager));
    entityManager.transactional = transactional as unknown as EntityManager['transactional'];
    const requestContextSource = {
        name: 'default',
        fork: vi.fn(() => entityManager),
    } as unknown as EntityManager;
    const findItem = vi.fn(async () => reservation.orderItem.item);
    const service = new InventoryService(
        entityManager,
        { findOne: findItem } as unknown as EntityRepository<ItemEntity>,
        {
            findOne: vi.fn(async ({ id }: { id: bigint }) => reservations.find((candidate) => candidate.id === id)),
        } as unknown as EntityRepository<InventoryReservationEntity>,
        { findOne: vi.fn(async () => findMovement()) } as unknown as EntityRepository<InventoryMovementEntity>
    );

    return { service, persist, requestContextSource, findItem };
};

const createReservation = (): { item: ItemEntity; reservation: InventoryReservationEntity } => {
    const item = createItem(3);
    const orderItem = createOrderItem(item, 2);
    orderItem.id = 10n;
    const order = new OrderEntity();
    order.id = 40n;
    order.member = { id: 2n } as MemberEntity;
    order.status = OrderStatus.PENDING;
    order.deletedAt = null;
    order.items = new Collection(order, [orderItem]);
    order.paymentAttempts = new Collection(order);
    order.statusHistories = new Collection(order);
    orderItem.order = order;
    const reservation = InventoryReservationEntity.reserve(orderItem, EXPIRES_AT, NOW);
    reservation.id = 20n;
    return { item, reservation };
};

const createOrderItem = (item: ItemEntity, quantity: number): OrderItemEntity => {
    return { item, quantity } as OrderItemEntity;
};
