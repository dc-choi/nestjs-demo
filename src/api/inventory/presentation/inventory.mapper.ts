import type { InventoryTransitionResult } from '~/api/inventory/application/inventory-transition.result.js';
import type { InventoryMovementEntity } from '~/api/inventory/domain/entity/inventory-movement.entity.js';
import type { InventoryAdjustmentPayload } from '~/api/inventory/presentation/inventory-adjustment.payload.js';
import type { InventoryMovementRecordType } from '~/api/inventory/presentation/inventory-movement-record.type.js';
import type { InventoryTransitionPayload } from '~/api/inventory/presentation/inventory-transition.payload.js';

export const toInventoryTransitionPayload = (result: InventoryTransitionResult): InventoryTransitionPayload => {
    const { reservation, movement } = result;
    if (reservation.id == null) throw new Error('저장되지 않은 재고 예약입니다.');

    return {
        reservation: {
            id: reservation.id.toString(),
            orderItemId: reservation.orderItem.id.toString(),
            itemId: reservation.orderItem.item.id.toString(),
            quantity: reservation.quantity,
            status: reservation.status,
            expiresAt: reservation.expiresAt,
            consumedAt: reservation.consumedAt,
            releasedAt: reservation.releasedAt,
        },
        movement: movement ? toInventoryMovementType(movement) : null,
    };
};

export const toInventoryAdjustmentPayload = (movement: InventoryMovementEntity): InventoryAdjustmentPayload => {
    return { movement: toInventoryMovementType(movement) };
};

const toInventoryMovementType = (movement: InventoryMovementEntity): InventoryMovementRecordType => {
    if (movement.id == null) throw new Error('저장되지 않은 재고 원장입니다.');
    return {
        id: movement.id.toString(),
        type: movement.type,
        quantityDelta: movement.quantityDelta,
        stockAfter: movement.stockAfter,
        itemSku: movement.itemSku,
    };
};
