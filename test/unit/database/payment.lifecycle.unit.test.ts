import { EntityManager, type EntityRepository, RequestContext, type TransactionOptions } from '@mikro-orm/core';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ItemEntity } from '~/api/catalog/domain/entity/item.entity.js';
import { FulfillmentEntity } from '~/api/fulfillment/domain/entity/fulfillment.entity.js';
import { InventoryReservationEntity } from '~/api/inventory/domain/entity/inventory-reservation.entity.js';
import { MemberEntity } from '~/api/member/domain/entity/member.entity.js';
import { OrderItemEntity } from '~/api/order/domain/entity/order-item.entity.js';
import { OrderStatus } from '~/api/order/domain/entity/order-status.js';
import { OrderEntity } from '~/api/order/domain/entity/order.entity.js';
import type { PaymentInventoryPort } from '~/api/payment/application/payment-inventory.port.js';
import { PaymentWebhookService } from '~/api/payment/application/payment-webhook.service.js';
import { PaymentService } from '~/api/payment/application/payment.service.js';
import { PaymentAttemptStatus } from '~/api/payment/domain/entity/payment-attempt-status.js';
import { PaymentAttemptEntity } from '~/api/payment/domain/entity/payment-attempt.entity.js';
import { PaymentTransactionType } from '~/api/payment/domain/entity/payment-transaction-type.js';
import { PaymentTransactionEntity } from '~/api/payment/domain/entity/payment-transaction.entity.js';
import { PaymentWebhookEventStatus } from '~/api/payment/domain/entity/payment-webhook-event-status.js';
import { PaymentWebhookEventEntity } from '~/api/payment/domain/entity/payment-webhook-event.entity.js';
import { PaymentWebhookOutcome } from '~/api/payment/domain/entity/payment-webhook-outcome.js';
import { PaymentAttemptConflict } from '~/api/payment/domain/payment-attempt-conflict.error.js';
import { HmacPaymentWebhookSignatureVerifier } from '~/api/payment/infrastructure/hmac-payment-webhook-signature.verifier.js';
import type { EnvConfig } from '~/global/config/env/env.config.js';

const NOW = new Date('2026-09-04T00:00:00.000Z');
const ADMIN = { memberId: 1n, role: 'ADMIN' as const };

describe('결제 lifecycle', () => {
    it('매입을 한 번만 기록하고 재고 예약 소비와 주문 확정 이력을 같은 작업에서 만든다', async () => {
        const { attempt, reservation } = createAttempt();
        const persistence = createPaymentService(attempt);

        const first = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.capture(
                ADMIN,
                { paymentAttemptId: attempt.id, idempotencyKey: 'capture-1', providerTransactionId: 'tx-capture-1' },
                NOW
            )
        );
        first.transaction!.id = 50n;
        persistence.findTransaction.mockResolvedValue(first.transaction);

        const replay = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.capture(
                ADMIN,
                { paymentAttemptId: attempt.id, idempotencyKey: 'capture-1', providerTransactionId: 'tx-capture-1' },
                NOW
            )
        );

        expect(replay.transaction).toBe(first.transaction);
        expect(attempt.status).toBe(PaymentAttemptStatus.CAPTURED);
        expect(reservation.status).toBe('CONSUMED');
        expect(attempt.order.status).toBe(OrderStatus.CONFIRMED);
        expect(attempt.transactions.getItems()).toHaveLength(1);
        expect(persistence.consumeForPayment).toHaveBeenCalledTimes(1);
        expect(persistence.persist).toHaveBeenCalledWith(
            expect.objectContaining({ type: PaymentTransactionType.CAPTURE, amount: '100' })
        );
        expect(persistence.persist).toHaveBeenCalledWith(
            expect.objectContaining({ fromStatus: OrderStatus.PENDING, toStatus: OrderStatus.CONFIRMED })
        );
    });

    it('웹훅 수명주기 진입점은 호출자 트랜잭션 밖에서 조회나 상태 변경을 하지 않는다', async () => {
        const { attempt, reservation } = createAttempt();
        const persistence = createPaymentService(attempt, { callerTransaction: false });
        const command = {
            provider: 'demo-pay',
            providerEventId: 'event-without-transaction',
            providerPaymentId: attempt.providerPaymentId,
            payloadHash: 'a'.repeat(64),
            outcome: PaymentWebhookOutcome.CAPTURED,
            providerTransactionId: 'capture-without-transaction',
        };

        await expect(persistence.service.lockAttemptForWebhook(attempt.id)).rejects.toThrow(
            'Payment webhook lifecycle requires the caller transaction'
        );
        await expect(
            persistence.service.applyWebhookOutcome({
                attempt: attempt,
                command: command,
                idempotencyKey: 'webhook:without-transaction',
                now: NOW,
            })
        ).rejects.toThrow('Payment webhook lifecycle requires the caller transaction');

        expect(persistence.findAttempt).not.toHaveBeenCalled();
        expect(attempt.status).toBe(PaymentAttemptStatus.PENDING);
        expect(reservation.status).toBe('RESERVED');
        expect(persistence.consumeForPayment).not.toHaveBeenCalled();
        expect(persistence.persist).not.toHaveBeenCalled();
    });

    it('매입 Webhook 금액이 주문 금액과 다르면 상태와 원장을 변경하지 않고 같은 금액은 허용한다', async () => {
        const { attempt, reservation } = createAttempt();
        const persistence = createPaymentService(attempt);
        const command = {
            provider: 'demo-pay',
            providerEventId: 'capture-amount',
            providerPaymentId: attempt.providerPaymentId,
            payloadHash: 'a'.repeat(64),
            outcome: PaymentWebhookOutcome.CAPTURED,
            providerTransactionId: 'tx-capture-amount',
        };

        for (const amount of ['0', '1']) {
            await expect(
                RequestContext.create(persistence.requestContextSource, () =>
                    persistence.service.applyWebhookOutcome({
                        attempt: attempt,
                        command: { ...command, amount },
                        idempotencyKey: 'webhook:capture-amount',
                        now: NOW,
                    })
                )
            ).rejects.toBeInstanceOf(BadRequestException);
        }
        expect(attempt.status).toBe(PaymentAttemptStatus.PENDING);
        expect(attempt.order.status).toBe(OrderStatus.PENDING);
        expect(reservation.status).toBe('RESERVED');
        expect(persistence.consumeForPayment).not.toHaveBeenCalled();
        expect(persistence.persist).not.toHaveBeenCalled();

        const result = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.applyWebhookOutcome({
                attempt: attempt,
                command: { ...command, amount: '100.000' },
                idempotencyKey: 'webhook:capture-amount',
                now: NOW,
            })
        );
        expect(result.transaction?.amount).toBe('100');
        expect(attempt.status).toBe(PaymentAttemptStatus.CAPTURED);
    });

    it.each([undefined, null])('금액이 %s인 매입 Webhook은 기존 전액 매입 계약을 따른다', async (amount) => {
        const { attempt } = createAttempt();
        const persistence = createPaymentService(attempt);
        const result = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.applyWebhookOutcome({
                attempt: attempt,
                command: {
                    provider: 'demo-pay',
                    providerEventId: 'capture-without-amount',
                    providerPaymentId: attempt.providerPaymentId,
                    payloadHash: 'a'.repeat(64),
                    outcome: PaymentWebhookOutcome.CAPTURED,
                    providerTransactionId: 'tx-capture-without-amount',
                    amount,
                },
                idempotencyKey: 'webhook:capture-without-amount',
                now: NOW,
            })
        );
        expect(result.transaction?.amount).toBe('100');
    });

    it('누적 환불이 매입액을 넘지 않게 하고 부분 및 전액 환불 상태를 구분한다', async () => {
        const { attempt } = createAttempt();
        attempt.capture(NOW);
        attempt.order.transition({ to: OrderStatus.CONFIRMED, actorType: 'PROVIDER', occurredAt: NOW });
        PaymentTransactionEntity.succeed({
            paymentAttempt: attempt,
            type: PaymentTransactionType.CAPTURE,
            amount: '100',
            idempotencyKey: 'capture-1',
            providerTransactionId: 'tx-capture-1',
            processedAt: NOW,
        });
        const persistence = createPaymentService(attempt);

        await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.refund(
                ADMIN,
                {
                    paymentAttemptId: attempt.id,
                    amount: '40',
                    idempotencyKey: 'refund-1',
                    providerTransactionId: 'tx-r1',
                },
                NOW
            )
        );
        expect(attempt.status).toBe(PaymentAttemptStatus.PARTIALLY_REFUNDED);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.refund(
                    ADMIN,
                    {
                        paymentAttemptId: attempt.id,
                        amount: '61',
                        idempotencyKey: 'refund-too-much',
                        providerTransactionId: 'tx-r2',
                    },
                    NOW
                )
            )
        ).rejects.toThrow('환불 누적 금액은 매입 금액을 초과할 수 없습니다.');

        await RequestContext.create(persistence.requestContextSource, () =>
            persistence.service.refund(
                ADMIN,
                {
                    paymentAttemptId: attempt.id,
                    amount: '60',
                    idempotencyKey: 'refund-2',
                    providerTransactionId: 'tx-r3',
                },
                NOW
            )
        );
        expect(attempt.status).toBe(PaymentAttemptStatus.REFUNDED);
    });

    it('진행 중인 배송이 있으면 전액 환불을 거부한다', async () => {
        const { attempt } = createAttempt();
        attempt.capture(NOW);
        attempt.order.transition({ to: OrderStatus.CONFIRMED, actorType: 'PROVIDER', occurredAt: NOW });
        PaymentTransactionEntity.succeed({
            paymentAttempt: attempt,
            type: PaymentTransactionType.CAPTURE,
            amount: '100',
            idempotencyKey: 'capture-active-fulfillment',
            providerTransactionId: 'tx-capture-active-fulfillment',
            processedAt: NOW,
        });
        FulfillmentEntity.create(attempt.order, 'active-fulfillment', [
            { orderItem: attempt.order.items.getItems()[0], quantity: 1 },
        ]);
        const persistence = createPaymentService(attempt);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.refund(
                    ADMIN,
                    {
                        paymentAttemptId: attempt.id,
                        amount: '100',
                        idempotencyKey: 'refund-active-fulfillment',
                        providerTransactionId: 'tx-refund-active-fulfillment',
                    },
                    NOW
                )
            )
        ).rejects.toBeInstanceOf(ConflictException);
        expect(attempt.status).toBe(PaymentAttemptStatus.CAPTURED);
    });

    it('잘못된 결제 상태와 금액을 HTTP 예외로 번역한다', async () => {
        const { attempt } = createAttempt();
        attempt.capture(NOW);
        const persistence = createPaymentService(attempt);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.fail(
                    ADMIN,
                    {
                        paymentAttemptId: attempt.id,
                        idempotencyKey: 'fail-captured',
                        errorCode: 'PROVIDER_FAILURE',
                    },
                    NOW
                )
            )
        ).rejects.toBeInstanceOf(ConflictException);
        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.refund(
                    ADMIN,
                    {
                        paymentAttemptId: attempt.id,
                        amount: '0',
                        idempotencyKey: 'refund-zero',
                        providerTransactionId: 'tx-refund-zero',
                    },
                    NOW
                )
            )
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('이미 실패한 결제의 새 실패 요청은 실패 거래를 중복 기록하지 않고 Conflict로 거절한다', async () => {
        const { attempt } = createAttempt();
        const persistence = createPaymentService(attempt);
        const fail = (idempotencyKey: string) =>
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.fail(
                    ADMIN,
                    { paymentAttemptId: attempt.id, idempotencyKey, errorCode: 'PROVIDER_DECLINED' },
                    NOW
                )
            );

        await fail('fail-1');
        await expect(fail('fail-2')).rejects.toThrow(
            new ConflictException('이미 다른 요청으로 실패 처리된 결제입니다.')
        );

        expect(attempt.status).toBe(PaymentAttemptStatus.FAILED);
        expect(attempt.transactions.getItems()).toHaveLength(1);
        expect(persistence.persist).toHaveBeenCalledTimes(1);
    });

    it('매입할 수 없는 결제 시도는 예약을 소비하기 전에 Entity 규칙 위반을 Conflict로 번역한다', async () => {
        const { attempt, reservation } = createAttempt();
        attempt.fail('PROVIDER_DECLINED', null);
        // 만료된 예약이어도 결제 시도 상태 충돌을 먼저 알린다.
        reservation.expiresAt = new Date(NOW.getTime() - 1);
        const persistence = createPaymentService(attempt);

        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.service.capture(
                    ADMIN,
                    {
                        paymentAttemptId: attempt.id,
                        idempotencyKey: 'capture-failed',
                        providerTransactionId: 'tx-failed',
                    },
                    NOW
                )
            )
        ).rejects.toThrow(new ConflictException('FAILED 결제 시도는 매입할 수 없습니다.'));

        expect(reservation.status).toBe('RESERVED');
        expect(attempt.order.status).toBe(OrderStatus.PENDING);
        expect(persistence.consumeForPayment).not.toHaveBeenCalled();
        expect(persistence.persist).not.toHaveBeenCalled();
    });

    it('환불 판정은 상태를 바꾸지 않고 누적 한도와 환불 가능 상태를 Entity가 검증한다', () => {
        const { attempt } = createAttempt();
        expect(() => attempt.isFullRefund('1')).toThrow(
            new PaymentAttemptConflict('PENDING 결제 시도는 환불할 수 없습니다.')
        );
        attempt.capture(NOW);
        PaymentTransactionEntity.succeed({
            paymentAttempt: attempt,
            type: PaymentTransactionType.CAPTURE,
            amount: '100',
            idempotencyKey: 'capture-1',
            providerTransactionId: 'tx-capture-1',
            processedAt: NOW,
        });

        expect(attempt.isFullRefund('100.000')).toBe(true);
        expect(attempt.isFullRefund('99.999')).toBe(false);
        expect(() => attempt.isFullRefund('100.001')).toThrow(
            new RangeError('환불 누적 금액은 매입 금액을 초과할 수 없습니다.')
        );
        expect(attempt.status).toBe(PaymentAttemptStatus.CAPTURED);

        attempt.refund('99.999');
        expect(attempt.status).toBe(PaymentAttemptStatus.PARTIALLY_REFUNDED);
    });

    it('동일한 Webhook 배달은 inbox 한 행만 만들고 payload가 바뀐 재사용은 거부한다', async () => {
        const { attempt } = createAttempt();
        let storedEvent: PaymentWebhookEventEntity | null = null;
        const persistence = createPaymentService(attempt, {
            findWebhook: vi.fn(async () => storedEvent),
            persist: vi.fn((entity: object) => {
                if (entity instanceof PaymentWebhookEventEntity) {
                    entity.id = 70n;
                    storedEvent = entity;
                }
            }),
        });
        const command = {
            provider: 'demo-pay',
            providerEventId: 'event-1',
            providerPaymentId: 'payment-1',
            payloadHash: 'a'.repeat(64),
        };

        const first = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.webhook.receiveWebhook(command, NOW)
        );
        const replay = await RequestContext.create(persistence.requestContextSource, () =>
            persistence.webhook.receiveWebhook(command, NOW)
        );

        expect(replay.event).toBe(first.event);
        expect(first.event.status).toBe(PaymentWebhookEventStatus.RECEIVED);
        expect(persistence.persist).toHaveBeenCalledTimes(1);
        await expect(
            RequestContext.create(persistence.requestContextSource, () =>
                persistence.webhook.receiveWebhook({ ...command, payloadHash: 'b'.repeat(64) }, NOW)
            )
        ).rejects.toThrow('다른 payload');
    });

    it('HMAC verifier는 식별자 경계와 raw body byte를 고정한 SHA-256 서명만 허용한다', () => {
        const verifier = new HmacPaymentWebhookSignatureVerifier({
            get: vi.fn(() => 'test-secret'),
        } as unknown as ConfigService<EnvConfig, true>);
        const rawBody = Buffer.from('{"결과":"승인.✓"}');
        const signature = createHmac('sha256', 'test-secret')
            .update(`${JSON.stringify(['a.b', 'c'])}.`)
            .update(rawBody)
            .digest('hex');

        expect(
            verifier.verify({
                provider: 'a.b',
                providerEventId: 'c',
                rawBody,
                signature: `sha256=${signature}`,
            })
        ).toBe(true);
        expect(
            verifier.verify({
                provider: 'a',
                providerEventId: 'b.c',
                rawBody,
                signature,
            })
        ).toBe(false);
        expect(
            verifier.verify({
                provider: 'a.b',
                providerEventId: 'c',
                rawBody: Buffer.from('{"결과": "승인.✓"}'),
                signature,
            })
        ).toBe(false);
        expect(
            verifier.verify({
                provider: 'a.b',
                providerEventId: 'c',
                rawBody,
                signature: createHmac('sha256', 'test-secret').update('a.b.c.').update(rawBody).digest('hex'),
            })
        ).toBe(false);

        const unicodeSignature = createHmac('sha256', 'test-secret')
            .update(`${JSON.stringify(['결제.제공자', '행사.🌟'])}.`)
            .update(rawBody)
            .digest('hex');
        expect(
            verifier.verify({
                provider: '결제.제공자',
                providerEventId: '행사.🌟',
                rawBody,
                signature: unicodeSignature,
            })
        ).toBe(true);
    });
});

const createPaymentService = (
    attempt: PaymentAttemptEntity,
    overrides: {
        readonly findWebhook?: () => Promise<PaymentWebhookEventEntity | null>;
        readonly persist?: (entity: object) => void;
        readonly callerTransaction?: boolean;
    } = {}
) => {
    const persist = vi.fn(overrides.persist ?? (() => undefined));
    const entityManager = Object.assign(Object.create(EntityManager.prototype), { persist }) as EntityManager;
    entityManager.isInTransaction = vi.fn(() => overrides.callerTransaction ?? true);
    entityManager.lock = vi.fn(async () => undefined) as unknown as EntityManager['lock'];
    const transactional = vi.fn<
        (work: (entityManager: EntityManager) => Promise<unknown>, options?: TransactionOptions) => Promise<unknown>
    >(async (work) => work(entityManager));
    entityManager.transactional = transactional as unknown as EntityManager['transactional'];
    const requestContextSource = {
        name: 'default',
        fork: vi.fn(() => entityManager),
    } as unknown as EntityManager;
    const findTransaction = vi.fn<() => Promise<PaymentTransactionEntity | null>>().mockResolvedValue(null);
    const consumeForPayment = vi.fn((reservation: InventoryReservationEntity, now: Date) => reservation.consume(now));

    const findAttempt = vi.fn(async () => attempt);
    const attemptRepository = { findOne: findAttempt } as unknown as EntityRepository<PaymentAttemptEntity>;
    const transactionRepository = {
        findOne: findTransaction,
    } as unknown as EntityRepository<PaymentTransactionEntity>;
    const webhookRepository = {
        findOne: overrides.findWebhook ?? vi.fn<() => Promise<null>>().mockResolvedValue(null),
    } as unknown as EntityRepository<PaymentWebhookEventEntity>;
    const service = new PaymentService(
        entityManager,
        { findOne: vi.fn(async () => attempt.order) } as unknown as EntityRepository<OrderEntity>,
        attemptRepository,
        transactionRepository,
        { consumeForPayment } satisfies PaymentInventoryPort
    );
    const webhook = new PaymentWebhookService(
        entityManager,
        attemptRepository,
        transactionRepository,
        webhookRepository,
        service
    );

    return { service, webhook, persist, findAttempt, findTransaction, consumeForPayment, requestContextSource };
};

const createAttempt = (): { attempt: PaymentAttemptEntity; reservation: InventoryReservationEntity } => {
    const item = {
        id: 10n,
        name: '품목',
        sku: 'sku-10',
        totalPrice: '100',
        supplyPrice: '100',
        vat: '0',
        isTaxFree: true,
        product: { id: 20n, revision: 1, name: '상품', description: null, returnPolicy: null },
        optionValues: { getItems: () => [] },
    } as unknown as ItemEntity;
    const orderItem = OrderItemEntity.create({ quantity: 1, item });
    orderItem.id = 30n;
    const order = OrderEntity.place({
        member: { id: 2n } as MemberEntity,
        orderNumber: 'order-1',
        idempotencyKey: 'payment-fixture-order',
        requestFingerprint: '0'.repeat(64),
        currencyCode: 'KRW',
        items: [orderItem],
        placedAt: NOW,
    });
    order.id = 40n;
    const reservation = InventoryReservationEntity.reserve(orderItem, new Date('2026-09-04T00:15:00.000Z'), NOW);
    reservation.id = 41n;
    const attempt = PaymentAttemptEntity.create({
        order,
        provider: 'demo-pay',
        idempotencyKey: 'attempt-1',
        providerPaymentId: 'payment-1',
    });
    attempt.id = 42n;
    return { attempt, reservation };
};
